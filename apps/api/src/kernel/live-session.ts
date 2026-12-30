/**
 * One live voice and screen session: the server's side of it.
 *
 * The person's Mac speaks to the model provider directly. This side opens the
 * session, listens on its control channel, holds and charges credits for its
 * seconds, and ends it. Speech, screen, transcripts and connection
 * descriptions pass through and are never stored or logged.
 */
import type {
	RuntimeVoiceReceipt,
	VoiceUsageMeasurement,
} from "@tedix/voice/billing";

/**
 * Credits are held for this many seconds at a time. Most sessions are short,
 * and a person with few credits left can still start one.
 */
export const LIVE_PART_SECONDS = 120;
/** Usage arrives about once a minute: take the next part this much earlier. */
const LIVE_PART_MARGIN_SECONDS = 65;
/** A hold lives ten minutes; replace it before that, however little was used. */
const LIVE_PART_MAX_AGE_MS = 8 * 60_000;
/** Without a working hold for this long, the session ends. */
const LIVE_PART_LIMIT_MS = 10 * 60_000;
/** An open session costs the same in silence, so a quiet one closes soon. */
export const LIVE_IDLE_LIMIT_MS = 75_000;
/** A running action keeps it open, but never longer than this without speech. */
export const LIVE_SILENCE_LIMIT_MS = 30 * 60_000;
/** The Mac sends a sign of life every 15 seconds. */
export const LIVE_CLIENT_TIMEOUT_MS = 45_000;
const CLOSE_CONFIRMATION_MS = 5_000;
const CONTROL_RETRIES = 3;
/** The provider ends every session after two hours. */
const PROVIDER_LIFETIME_MS = 2 * 60 * 60_000;

export const LIVE_END_MESSAGES = {
	stopped: "The live session ended.",
	replaced: "A new live session started, so this one ended.",
	connection_lost: "The connection was lost, so the live session ended.",
	signed_out: "Sign in to Tedix again to continue.",
	access_changed: "Your access to this organization changed.",
	credits:
		"The live session ended because no more Tedix credits can be used for it.",
	idle: "Nobody spoke for a while, so the live session closed.",
	provider_ended: "The live session ended.",
} as const;
export type LiveEndReason = keyof typeof LIVE_END_MESSAGES;

/** What a restarted object needs to end and charge a session. No content. */
export interface LiveSessionState {
	sessionId: string;
	openedAt: number;
	usedSeconds: number;
	/** The open credit hold, or null when the next one is still to be taken. */
	receipt: RuntimeVoiceReceipt | null;
	/** Seconds charged by earlier holds. */
	chargedSeconds: number;
	heldAt: number;
}

/** The control channel of a running session at the provider. */
export interface LiveControl {
	send(data: string): void;
	close(): void;
	/** Called once per message, then once with null when the channel is gone. */
	listen(receive: (data: string | null) => void): void;
}

export interface LiveSessionPorts {
	/** Hold credits for the next part; null when the organization may not. */
	admit(): Promise<RuntimeVoiceReceipt | null>;
	finish(
		receipt: RuntimeVoiceReceipt,
		outcome: { usage: VoiceUsageMeasurement } | { reason: string },
	): Promise<void>;
	open(sdp: string): Promise<{ sessionId: string; sdp: string }>;
	/** Null when the provider no longer has the session. */
	attach(sessionId: string): Promise<LiveControl | null>;
	save(state: LiveSessionState | null): Promise<void>;
	tell(message: Record<string, unknown>): void;
	/** The session is over and charged; the Mac's connection can close. */
	ended(reason: LiveEndReason, seconds: number): void;
	fail(event: string, error: unknown): void;
	now(): number;
}

interface ProviderEvent {
	type?: string;
	usage?: { seconds?: number };
}

function parseEvent(data: string): ProviderEvent {
	try {
		const event: unknown = JSON.parse(data);
		return event && typeof event === "object" ? (event as ProviderEvent) : {};
	} catch {
		return {};
	}
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class LiveSession {
	#state: LiveSessionState | null = null;
	#control: LiveControl | null = null;
	#lastSpeechAt = 0;
	#lastActionAt = 0;
	#ending: Promise<void> | null = null;
	/** Set by the first end: from here on the session is only closed. */
	#over: LiveEndReason | null = null;
	#closed: (() => void) | null = null;
	#confirmed = false;
	/** Credit steps run one after the other. */
	#credits: Promise<unknown> = Promise.resolve();

	constructor(private readonly ports: LiveSessionPorts) {}

	/** Open the session. Nothing reaches the Mac before we can also end it. */
	async start(
		receipt: RuntimeVoiceReceipt,
		sdp: string,
	): Promise<{ sdp: string }> {
		const { ports } = this;
		if (this.#over) {
			await ports.finish(receipt, { reason: "unused" });
			throw new Error("The live session already ended");
		}
		let opened: { sessionId: string; sdp: string };
		try {
			opened = await ports.open(sdp);
		} catch (error) {
			await ports.finish(receipt, { reason: "provider_failed" });
			throw error;
		}
		const now = ports.now();
		this.#lastSpeechAt = now;
		this.#state = {
			sessionId: opened.sessionId,
			openedAt: now,
			usedSeconds: 0,
			receipt,
			chargedSeconds: 0,
			heldAt: now,
		};
		await ports.save(this.#state);
		// The person may have stopped or left while the session opened.
		if (!(await this.#connect()) || this.#over) {
			await this.end(this.#over ?? "provider_ended");
			throw new Error("The live session could not be watched");
		}
		return { sdp: opened.sdp };
	}

	/** Finish a session whose object restarted: close it and charge it. */
	async recover(state: LiveSessionState): Promise<void> {
		this.#state = state;
		await this.end("connection_lost");
	}

	/** The Mac is still carrying out a task. */
	acting(): void {
		this.#lastActionAt = this.ports.now();
	}

	#idle(): boolean {
		const now = this.ports.now();
		const quietSince = Math.max(this.#lastSpeechAt, this.#lastActionAt);
		return (
			now - quietSince >= LIVE_IDLE_LIMIT_MS ||
			now - this.#lastSpeechAt >= LIVE_SILENCE_LIMIT_MS
		);
	}

	/** Runs every few seconds: an unfinished end, silence, and old holds. */
	tick(): Promise<void> | undefined {
		if (!this.#state) return;
		if (this.#over) return this.#endSoon(this.#over);
		if (this.#idle()) return this.#endSoon("idle");
		this.#renewCredits();
	}

	/** True while a session at the provider may still need closing. */
	get open(): boolean {
		return this.#state !== null;
	}

	/**
	 * Close the session, charge what it used and forget it. Rejects when the
	 * provider did not confirm the end; the stored state then stays, so the
	 * caller can try again.
	 */
	end(reason: LiveEndReason): Promise<void> {
		this.#over ??= reason;
		this.#ending ??= this.#end(this.#over).finally(() => {
			this.#ending = null;
		});
		return this.#ending;
	}

	async #end(reason: LiveEndReason): Promise<void> {
		const { ports } = this;
		const state = this.#state;
		if (!state) return ports.ended(reason, 0);
		try {
			await this.#close(state);
		} catch (error) {
			ports.ended(reason, state.usedSeconds);
			throw error;
		}
		await this.#credits;
		const elapsed = Math.ceil((ports.now() - state.openedAt) / 1_000);
		// Without a last total, charge at most one missed usage update.
		const seconds = this.#confirmed
			? state.usedSeconds
			: Math.max(state.usedSeconds, Math.min(elapsed, state.usedSeconds + 60));
		await this.#settlePart(state, seconds, this.#confirmed);
		this.#state = null;
		await ports.save(null);
		ports.ended(reason, seconds);
	}

	async #close(state: LiveSessionState): Promise<void> {
		if (this.#confirmed) return;
		let control = this.#control;
		if (!control) {
			control = await this.ports.attach(state.sessionId).catch((error) => {
				if (this.ports.now() - state.openedAt > PROVIDER_LIFETIME_MS)
					return null;
				throw error;
			});
			if (!control) return;
			this.#listen(control);
		}
		const closed = new Promise<void>((resolve) => {
			this.#closed = resolve;
		});
		try {
			control.send(JSON.stringify({ type: "session.close" }));
		} catch {
			// The channel just broke: the next attempt opens a new one.
		}
		await Promise.race([closed, wait(CLOSE_CONFIRMATION_MS)]);
		this.#control = null;
		control.close();
		if (!this.#confirmed)
			throw new Error("The provider did not confirm the end of the session");
	}

	async #connect(): Promise<boolean> {
		for (let attempt = 0; attempt < CONTROL_RETRIES; attempt++) {
			const state = this.#state;
			if (!state || this.#over || this.#confirmed) return false;
			try {
				const control = await this.ports.attach(state.sessionId);
				if (!control) return false;
				this.#listen(control);
				return true;
			} catch (error) {
				this.ports.fail("live_session.control_failed", error);
				await wait(500 * 2 ** attempt);
			}
		}
		return false;
	}

	#listen(control: LiveControl): void {
		this.#control = control;
		control.listen((data) => {
			if (data !== null) return this.#receive(parseEvent(data));
			if (this.#control !== control) return;
			this.#control = null;
			this.#closed?.();
			if (this.#state && !this.#over && !this.#confirmed)
				void this.#connect().then((connected) => {
					if (!connected) void this.#endSoon("connection_lost");
				});
		});
	}

	#receive(event: ProviderEvent): void {
		const state = this.#state;
		if (!state) return;
		if (
			event.type === "session.input_transcript.delta" ||
			event.type === "session.output_transcript.delta"
		) {
			this.#lastSpeechAt = this.ports.now();
			return;
		}
		if (
			event.type !== "session.usage.updated" &&
			event.type !== "session.closed"
		)
			return;
		const seconds = event.usage?.seconds;
		if (typeof seconds === "number" && Number.isFinite(seconds))
			state.usedSeconds = Math.max(state.usedSeconds, Math.ceil(seconds));
		if (event.type === "session.closed") {
			this.#confirmed = true;
			this.#closed?.();
			if (!this.#over) void this.#endSoon("provider_ended");
			return;
		}
		this.ports.tell({ type: "usage", seconds: state.usedSeconds });
		this.#renewCredits();
	}

	#endSoon(reason: LiveEndReason): Promise<void> {
		return this.end(reason).catch((error: unknown) =>
			this.ports.fail("live_session.end_failed", error),
		);
	}

	/** Charge a used-up part and hold the next one, or end without credits. */
	#renewCredits(): void {
		this.#credits = this.#credits.then(async () => {
			const state = this.#state;
			if (!state || this.#over) return;
			const { now, admit, save, fail } = this.ports;
			try {
				const used = state.usedSeconds - state.chargedSeconds;
				if (
					state.receipt &&
					used < LIVE_PART_SECONDS - LIVE_PART_MARGIN_SECONDS &&
					now() - state.heldAt < LIVE_PART_MAX_AGE_MS
				)
					return await save(state);
				await this.#settlePart(state, state.usedSeconds, true);
				state.receipt = await admit();
				// Not awaited: ending waits for this very step.
				if (!state.receipt) return void this.#endSoon("credits");
				state.heldAt = now();
				await save(state);
			} catch (error) {
				// A failed read or write is tried again on the next tick.
				fail("live_session.credits_failed", error);
				if (now() - state.heldAt >= LIVE_PART_LIMIT_MS)
					void this.#endSoon("credits");
			}
		});
	}

	async #settlePart(
		state: LiveSessionState,
		seconds: number,
		measured: boolean,
	): Promise<void> {
		if (!state.receipt) return;
		const quantity = seconds - state.chargedSeconds;
		await this.ports.finish(
			state.receipt,
			quantity > 0 ? { usage: { quantity, measured } } : { reason: "unused" },
		);
		state.receipt = null;
		state.chargedSeconds = seconds;
		await this.ports.save(state);
	}
}

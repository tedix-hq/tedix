import {
	type BillingReadPosition,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";
import {
	filterVoiceUtterance,
	installVoiceWireGuard,
	SingleSpeakerGate,
} from "@tedix/voice/runtime";
import { Agent, type Connection, type ConnectionContext } from "agents";
import {
	type Transcriber,
	type VoiceTurnContext,
	withVoice,
} from "agents/voice";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";
import {
	createVoiceCallTranscriber,
	createVoiceCallTts,
	recordVoiceCallSttUsage,
} from "./voice-call-audio";
import { sendVoiceRecap, streamVoiceConsult } from "./voice-call-consult";
import { type VoiceCallContext, VoiceCallSessions } from "./voice-call-session";
import {
	logTediVoiceEvent,
	logTediVoiceFailure,
	logTediVoiceTelemetry,
	voiceErrorRetryable,
} from "./voice-log";
import { buildVoiceCallRecap, type VoiceRecapTurn } from "./voice-recap";

const VoiceAgentBase = withVoice(Agent<Cloudflare.Env>);

/**
 * Live browser voice uses a sibling Durable Object with its own WebSocket
 * lifecycle. The SDK's call history is scratch; spoken turns and the optional
 * end-of-call recap go through AgentTediDO into the same session as typed chat.
 */
export class VoiceCallDO extends VoiceAgentBase {
	// Keep the realtime STT socket alive and omit the DO name from the client.
	static options = { hibernate: false, sendIdentityOnConnect: false };

	tts = createVoiceCallTts(
		this.env,
		() => this.#activeContext,
		(work) => this.ctx.waitUntil(work),
	);

	#sessions = new VoiceCallSessions();
	#activeConnectionId: string | null = null;
	#activeContext: VoiceCallContext | null = null;
	#speakerGate = new SingleSpeakerGate();

	constructor(...args: ConstructorParameters<typeof VoiceAgentBase>) {
		super(...args);
		// Install after the mixin's own onMessage wrapper. Normalize Blob frames
		// before the SDK routes ArrayBuffers to STT, preserving PCM frame order.
		installVoiceWireGuard(this, {
			log: (event, fields) => this.#vlog(event, fields),
		});
	}

	/** Read-only operator RPC: the saved words of past calls. */
	billingReadCounts(from?: BillingReadPosition) {
		return countBillingReads(this.ctx.storage, from);
	}

	#vlog(event: string, fields?: Record<string, unknown>): void {
		logTediVoiceTelemetry("voice-call", event, fields);
	}

	override createTranscriber(connection: Connection): Transcriber | null {
		return createVoiceCallTranscriber(
			this.env,
			this.#sessions.get(connection),
			(work) => this.ctx.waitUntil(work),
			{
				fields: () => ({
					conn: connection.id,
					slug: this.#sessions.get(connection)?.slug,
				}),
				log: (event, fields) => this.#vlog(event, fields),
			},
		);
	}

	override async onConnect(
		connection: Connection,
		ctx: ConnectionContext,
	): Promise<void> {
		try {
			(connection as { binaryType?: string }).binaryType = "arraybuffer";
		} catch {
			// The wire guard still handles Blob frames when binaryType isn't settable.
		}
		try {
			this.#sessions.capture(connection, ctx.request, this.name);
		} catch (err) {
			logTediVoiceFailure("voice-call", "voice.context_capture_failed", err);
		}
		await requireUnrestrictedModelEgress(
			this.env,
			this.#sessions.get(connection)?.organizationId ?? "",
			"Live voice",
		);
		await super.onConnect(connection, ctx);
	}

	// The edge authenticates the upgrade. A call also needs routing context and
	// an available speaker slot for this tedi and conversation.
	override beforeCallStart(connection: Connection): boolean {
		const ctx = this.#sessions.get(connection);
		if (!ctx) {
			logTediVoiceEvent("voice-call", "voice.call_context_missing", {
				connectionId: connection.id,
			});
			return false;
		}
		const claimed = this.#speakerGate.tryClaim(connection, {
			fields: () => ({ conn: connection.id, slug: ctx.slug }),
			log: (event, fields) => this.#vlog(event, fields),
		});
		if (claimed) {
			this.#activeConnectionId = connection.id;
			this.#activeContext = ctx;
		}
		return claimed;
	}

	override afterTranscribe(
		transcript: string,
		connection: Connection,
	): string | null {
		return filterVoiceUtterance(transcript, {
			fields: () => ({
				conn: connection.id,
				slug: this.#sessions.get(connection)?.slug,
			}),
			log: (event, fields) => this.#vlog(event, fields),
		});
	}

	override async onCallStart(connection: Connection): Promise<void> {
		const ctx = this.#sessions.get(connection);
		if (ctx) ctx.providerStartedAt = Date.now();
		this.#vlog("call.start", {
			conn: connection.id,
			slug: ctx?.slug,
			agent: ctx?.isolateAgentId,
		});
		await super.onCallStart(connection);
	}

	override async onInterrupt(connection: Connection): Promise<void> {
		this.#vlog("interrupt", { conn: connection.id });
		await super.onInterrupt(connection);
	}

	override onError(connectionOrError: unknown, maybeError?: unknown): void {
		const isConnectionError = maybeError !== undefined;
		const connection = isConnectionError
			? (connectionOrError as Connection)
			: undefined;
		const error = isConnectionError ? maybeError : connectionOrError;
		logTediVoiceFailure("voice-call", "voice.on_error", error, {
			connectionId: connection?.id,
			retryable: voiceErrorRetryable(error),
		});
	}

	// Deltas let the SDK start synthesis while the canonical turn is still
	// generating. The SDK aborts the stream on barge-in or disconnect.
	override async onTurn(
		transcript: string,
		context: VoiceTurnContext,
	): Promise<string | AsyncIterable<string>> {
		const ctx = this.#sessions.get(context.connection);
		if (!ctx) {
			logTediVoiceEvent("voice-call", "voice.turn_context_missing", {
				connectionId: context.connection.id,
			});
			return "Sorry, this voice call lost its session context. Please reconnect.";
		}
		this.#vlog("turn.start", {
			conn: context.connection.id,
			slug: ctx.slug,
			chars: transcript.length,
			history: context.messages.length,
		});
		const self = this;
		const conn = context.connection;
		const signal = context.signal;
		const startedAt = Date.now();
		return (async function* () {
			let chars = 0;
			try {
				for await (const delta of streamVoiceConsult(
					self.env,
					ctx,
					{
						mode: "turn",
						text: transcript,
						// Per-utterance stable id → stable runId on the canonical side.
						client_request_id: `${ctx.callId}:${Date.now()}`,
					},
					signal,
				)) {
					chars += delta.length;
					yield delta;
				}
			} catch (err) {
				if (signal.aborted) {
					self.#vlog("turn.aborted", {
						conn: conn.id,
						ms: Date.now() - startedAt,
						replyChars: chars,
					});
					return;
				}
				logTediVoiceFailure("voice-call", "voice.turn_stream_failed", err, {
					connectionId: conn.id,
				});
				if (chars === 0) {
					yield "I ran into a problem reaching the agent. Please try again in a moment.";
				}
				return;
			}
			self.#vlog("turn.done", {
				conn: conn.id,
				ms: Date.now() - startedAt,
				replyChars: chars,
				empty: chars === 0,
			});
			if (chars === 0) {
				yield "I didn't catch a response for that — could you say it again?";
			}
		})();
	}

	override async onCallEnd(connection: Connection): Promise<void> {
		this.#speakerGate.release(connection);
		if (this.#activeConnectionId === connection.id) {
			this.#activeConnectionId = null;
			this.#activeContext = null;
		}
		const ctx = this.#sessions.get(connection);
		if (ctx) await recordVoiceCallSttUsage(this.env, ctx, Date.now());
		this.#sessions.delete(connection);
		if (!ctx) return;
		try {
			const history = this.getConversationHistory();
			const transcript: VoiceRecapTurn[] = history
				.filter((m) => m.role === "user" || m.role === "assistant")
				.map((m) => ({
					role: m.role as "user" | "assistant",
					content: m.content,
				}))
				.filter(
					(t) => typeof t.content === "string" && t.content.trim().length > 0,
				);
			// An empty call should not add a recap turn to the canonical session.
			if (transcript.length === 0) {
				this.#vlog("recap.skipped", {
					conn: connection.id,
					slug: ctx.slug,
					reason: "no_transcript",
					ms: Date.now() - ctx.startedAt,
				});
				return;
			}
			const recap = buildVoiceCallRecap({
				transcript,
				durationMs: Date.now() - ctx.startedAt,
			});
			await sendVoiceRecap(this.env, ctx, {
				mode: "recap",
				recap,
				// Stable per-call id so a recap retry deduplicates to one run.
				client_request_id: `${ctx.callId}:recap`,
			});
		} catch (err) {
			logTediVoiceFailure("voice-call", "voice.recap_failed", err, {
				connectionId: connection.id,
			});
		}
	}

	// The mixin chains this hook on socket close but only calls onCallEnd on
	// explicit hangup. Release the speaker slot here as well for dropped calls.
	override onClose(connection: Connection, ...rest: unknown[]): void {
		const ctx = this.#sessions.get(connection);
		if (this.#activeConnectionId === connection.id) {
			this.#activeConnectionId = null;
			this.#activeContext = null;
		}
		if (this.#speakerGate.release(connection)) {
			this.#vlog("call.speaker_slot_cleared", {
				conn: connection.id,
				reason: "socket_close",
			});
		}
		if (ctx)
			this.ctx.waitUntil(recordVoiceCallSttUsage(this.env, ctx, Date.now()));
		this.#sessions.delete(connection);
		(super.onClose as ((...args: unknown[]) => unknown) | undefined)?.(
			connection,
			...rest,
		);
	}
}

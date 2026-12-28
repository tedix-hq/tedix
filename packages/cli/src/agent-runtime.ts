import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	AgentAdapter,
	AgentEvent,
	AgentOpenSession,
	AgentProbe,
	AgentSession,
	AgentSessionSnapshot,
	AgentTurn,
} from "./agent-adapter";
import { turnProcessBusy } from "./process-facts";
import { agentFailure } from "./agent-failure";
import { AgentUnavailable, whileAgentUnavailable } from "./agent-unavailable";

const compactAt = 1024;

/**
 * A single-consumer queue that never fails a slow consumer. When it fills, it
 * drops events a later queued event supersedes (liveness pings, older turn
 * snapshots, repeated statuses); every event that carries state stays in order.
 */
export class AgentEvents implements AsyncIterable<AgentEvent> {
	private queue: AgentEvent[] = [];
	private wake?: () => void;
	private ended = false;
	private limit = compactAt;
	push(event: AgentEvent) {
		if (this.ended) return;
		const last = this.queue.at(-1);
		if (
			event.type === "activity" &&
			last?.type === "activity" &&
			last.turnId === event.turnId
		)
			return;
		this.queue.push(event);
		if (this.queue.length >= this.limit) {
			this.queue = compactAgentEvents(this.queue);
			this.limit = Math.max(compactAt, this.queue.length * 2);
		}
		this.wake?.();
	}
	end() {
		this.ended = true;
		this.wake?.();
	}
	async *[Symbol.asyncIterator]() {
		for (;;) {
			const event = this.queue.shift();
			if (event) {
				if (!this.queue.length) this.limit = compactAt;
				yield event;
			} else if (this.ended) return;
			else
				await new Promise<void>((resolve) => {
					this.wake = resolve;
				});
		}
	}
}

/** Keeps order; drops only events whose meaning a later queued event carries. */
function compactAgentEvents(queue: AgentEvent[]) {
	const laterTurns = new Set<string>();
	const laterSnapshots = new Set<string>();
	const kept: AgentEvent[] = [];
	for (let index = queue.length - 1; index >= 0; index--) {
		const event = queue[index]!;
		const turnId = "turnId" in event ? event.turnId : undefined;
		const superseded =
			(event.type === "activity" && laterTurns.has(event.turnId)) ||
			(event.type === "turn_snapshot" && laterSnapshots.has(event.turnId));
		if (event.type === "turn_snapshot") laterSnapshots.add(event.turnId);
		if (turnId !== undefined) laterTurns.add(turnId);
		if (!superseded) kept.push(event);
	}
	kept.reverse();
	let status: string | undefined;
	return kept.filter((event) => {
		if (event.type !== "session_status") return true;
		if (event.status === status) return false;
		status = event.status;
		return true;
	});
}

export type StallCallbacks = Pick<
	StallOptions,
	"warnAfterMs" | "onWarning" | "onProgress" | "onStall"
>;
type SessionState = {
	active: boolean;
	stall?: AgentStallMonitor;
	stallCallbacks?: StallCallbacks;
};

export class AgentRuntime<Probe extends AgentProbe = AgentProbe> {
	private pendingTurns = new WeakMap<AgentSession, string>();
	private sessionState = new WeakMap<AgentSession, SessionState>();
	private cachedProbe?: {
		at: number;
		value: Promise<Probe>;
	};
	constructor(
		private adapter: Omit<AgentAdapter, "probe"> & { probe(): Promise<Probe> },
		private options: {
			probeTtlMs?: number;
			wait?: (ms: number) => Promise<void>;
			retryWaits?: readonly number[];
			now?: () => number;
		} = {},
	) {}

	/** Only reads and idempotent setup use this path. Sends never do. */
	async read<T>(run: () => Promise<T>): Promise<T> {
		return whileAgentUnavailable(
			async () => {
				try {
					return await run();
				} catch (error) {
					if (agentFailure(error, "setup").kind === "unavailable")
						throw error instanceof AgentUnavailable
							? error
							: new AgentUnavailable(agentFailure(error, "setup").message);
					throw error;
				}
			},
			this.options.wait,
			this.options.retryWaits,
		);
	}

	probe() {
		const now = (this.options.now ?? Date.now)();
		if (
			!this.cachedProbe ||
			now - this.cachedProbe.at >= (this.options.probeTtlMs ?? 60_000)
		) {
			const value = this.read(() => this.adapter.probe());
			this.cachedProbe = { at: now, value };
			void value.catch(() => {
				if (this.cachedProbe?.value === value) this.cachedProbe = undefined;
			});
		}
		return this.cachedProbe.value;
	}

	async openSession(options: AgentOpenSession) {
		const capabilities = this.adapter.capabilities();
		if (options.resume && capabilities.resume === "none")
			throw new Error("Agent cannot resume sessions");
		if (
			options.resume &&
			(options.resume.version !== 1 ||
				options.resume.cwd !== options.cwd ||
				options.resume.model !== options.model ||
				!isDeepStrictEqual(options.resume.settings, options.settings))
		)
			throw new Error(
				"Resume must keep the original workspace, model and settings",
			);
		// Allocate once, before retrying setup. A lost setup response must not create another session.
		const setupId = options.setupId ?? randomUUID();
		const session = await this.read(() =>
			this.adapter.openSession({ ...options, setupId }),
		);
		return this.manage(session);
	}

	async attachSession(sessionId: string) {
		const attach = this.adapter.attachSession?.bind(this.adapter);
		if (!attach) throw new Error("Agent cannot attach to an external session");
		return this.manage(await this.read(() => attach(sessionId)));
	}

	private manage(session: AgentSession) {
		const capabilities = this.adapter.capabilities();
		const state: SessionState = { active: false };
		const processBusy = session.turnProcessId
			? turnProcessBusy(() => session.turnProcessId!())
			: () =>
					!capabilities.longLivedProcess && capabilities.interrupt
						? undefined
						: false;
		const managed: AgentSession = {
			events: (async function* () {
				let turnId: string | undefined;
				let snapshot:
					| { progress: string; busy: boolean; at: number }
					| undefined;
				try {
					for await (const event of session.events) {
						if (event.type === "turn_started" && event.turnId !== turnId) {
							state.stall?.close();
							state.active = true;
							turnId = event.turnId;
							snapshot = undefined;
							const callbacks = state.stallCallbacks;
							state.stall = new AgentStallMonitor({
								busy: () => {
									if (!capabilities.reportsTurnLiveness) return processBusy();
									if (!snapshot || Date.now() - snapshot.at > 120_000) return;
									return snapshot.busy;
								},
								confirm: session.confirmStallSafe?.bind(session),
								onStall:
									capabilities.interrupt && session.interrupt
										? () => {
												callbacks?.onStall?.();
												void session.interrupt!().catch(() => {});
											}
										: undefined,
								onWarning: callbacks?.onWarning,
								onProgress: callbacks?.onProgress,
								warnAfterMs: callbacks?.warnAfterMs,
							});
						}
						if (!("turnId" in event) || event.turnId === turnId) {
							if (event.type === "turn_snapshot") {
								if (event.liveness.progress !== snapshot?.progress)
									state.stall?.progress();
								snapshot = { ...event.liveness, at: Date.now() };
							} else if (event.type === "turn_observation_lost") {
								state.stall?.close();
							} else state.stall?.event(event);
							if (event.type === "turn_terminal") {
								state.active = false;
								state.stall = undefined;
								turnId = undefined;
							}
						}
						yield event;
					}
				} finally {
					state.stall?.close();
				}
			})(),
			identity: session.identity,
			...(session.isIdle && { isIdle: session.isIdle.bind(session) }),
			...(session.canContinueTurn && {
				canContinueTurn: session.canContinueTurn.bind(session),
			}),
			...(session.isTurnStopped && {
				isTurnStopped: session.isTurnStopped.bind(session),
			}),
			startTurn: session.startTurn.bind(session),
			...(session.steer && { steer: session.steer.bind(session) }),
			...(session.confirmStallSafe && {
				confirmStallSafe: session.confirmStallSafe.bind(session),
			}),
			...(session.stalledByOutage && {
				stalledByOutage: session.stalledByOutage.bind(session),
			}),
			...(session.interrupt && { interrupt: session.interrupt.bind(session) }),
			recover: session.recover.bind(session),
			snapshot: session.snapshot.bind(session),
			close: () => {
				state.stall?.close();
				return session.close();
			},
		};
		this.sessionState.set(managed, state);
		return managed;
	}

	watchSession(session: AgentSession, callbacks: StallCallbacks | undefined) {
		const state = this.sessionState.get(session);
		if (!state) return;
		state.stallCallbacks = callbacks;
		if (!callbacks) state.stall?.close();
	}

	/** Persist intent before the send. After a lost reply only recovery may run. */
	async startTurn(
		session: AgentSession,
		turn: AgentTurn,
		checkpoint: (snapshot: AgentSessionSnapshot) => Promise<void>,
	) {
		const pending = session.snapshot().pending;
		if (
			pending?.marker === turn.marker ||
			this.pendingTurns.get(session) === turn.marker
		) {
			const delivery = await this.read(() => session.recover(turn.marker));
			if (delivery === "delivered") {
				await checkpoint(session.snapshot());
				return;
			}
			throw new Error(
				"Agent delivery is unconfirmed; the brief was not sent again",
			);
		}
		if (
			this.sessionState.get(session)?.active &&
			!this.adapter.capabilities().steering
		)
			throw new Error("Agent does not support steering an active turn");
		await checkpoint({
			...session.snapshot(),
			pending: {
				marker: turn.marker,
				...(turn.replayed && { replayed: true }),
			},
		});
		this.pendingTurns.set(session, turn.marker);
		const state = this.sessionState.get(session) ?? { active: false };
		state.active = true;
		this.sessionState.set(session, state);
		try {
			await session.startTurn(turn);
		} catch (error) {
			const delivery = await this.read(() => session.recover(turn.marker));
			if (delivery !== "delivered") throw error;
		}
		await checkpoint(session.snapshot());
	}

	async interrupt(session: AgentSession) {
		if (!this.adapter.capabilities().interrupt || !session.interrupt)
			throw new Error("Agent cannot interrupt turns");
		await session.interrupt();
	}
}

export const AGENT_STALL_WARNING_MS = 15 * 60_000;
const STALL_POLL_MS = 1000;
const STALL_SLEEP_GAP_MS = STALL_POLL_MS * 3;

type StallOptions = {
	warnAfterMs?: number;
	stopAfterWarningMs?: number;
	now?: () => number;
	busy: () => boolean | undefined;
	confirm?: () => Promise<boolean>;
	onWarning?: () => void;
	onProgress?: () => void;
	onStall?: () => void;
};

/** One monitor per turn. Undefined activity prevents a stop without reporting progress. */
export class AgentStallMonitor {
	private readonly now: () => number;
	private readonly warnAfterMs: number;
	private readonly stopAfterWarningMs: number;
	private readonly open = new Set<string>();
	private lastActivity: number;
	private lastCheck: number;
	private warningAt?: number;
	private generation = 0;
	private retryConfirmAt = 0;
	private sessionStatus?: Extract<
		AgentEvent,
		{ type: "session_status" }
	>["status"];
	private confirming = false;
	private ended = false;
	private timer?: ReturnType<typeof setInterval>;

	constructor(private readonly options: StallOptions) {
		this.now = options.now ?? Date.now;
		this.warnAfterMs = options.warnAfterMs ?? AGENT_STALL_WARNING_MS;
		this.stopAfterWarningMs =
			options.stopAfterWarningMs ?? this.warnAfterMs * 2;
		this.lastActivity = this.lastCheck = this.now();
	}

	start() {
		if (this.timer || this.ended) return;
		this.progress();
		this.lastCheck = this.now();
		this.timer = setInterval(
			() => void this.check(),
			Math.min(STALL_POLL_MS, this.warnAfterMs),
		);
		this.timer.unref();
	}

	progress() {
		if (this.ended) return;
		this.lastActivity = this.now();
		const warned = this.warningAt !== undefined;
		this.warningAt = undefined;
		this.retryConfirmAt = 0;
		this.generation++;
		if (warned) this.options.onProgress?.();
	}

	event(event: AgentEvent) {
		// A terminal ends observation; it is not progress after a warning.
		if (event.type === "turn_terminal") {
			this.close();
			return;
		}
		if (event.type === "session_status") {
			if (event.status === this.sessionStatus) return;
			this.sessionStatus = event.status;
		}
		this.progress();
		switch (event.type) {
			case "turn_started":
				this.start();
				break;
			case "session_status":
				if (event.status === "closed") this.close();
				else this.setOpen("session", event.status === "waiting");
				break;
			case "tool":
			case "request":
			case "subagent":
				this.setOpen(
					`${event.type}:${event.id}`,
					event.status === "open" || event.status === "pending",
				);
				break;
		}
	}

	setOpen(key: string, open: boolean) {
		this.progress();
		if (open) this.open.add(key);
		else this.open.delete(key);
	}

	private idle(at: number) {
		const busy = this.open.size > 0 || this.options.busy();
		if (busy === false) return true;
		if (busy === true) this.progress();
		else {
			this.lastActivity = at;
			if (this.warningAt !== undefined) this.warningAt = at;
			this.generation++;
		}
		return false;
	}

	async check() {
		if (this.ended) return;
		const at = this.now();
		const checkGap = at - this.lastCheck;
		this.lastCheck = at;
		if (checkGap < 0 || checkGap > STALL_SLEEP_GAP_MS) {
			this.progress();
			return;
		}
		if (!this.idle(at)) return;
		if (this.warningAt === undefined) {
			if (at - this.lastActivity < this.warnAfterMs) return;
			this.warningAt = at;
			this.options.onWarning?.();
			return;
		}
		if (
			!this.options.onStall ||
			this.confirming ||
			at < this.retryConfirmAt ||
			at - this.warningAt < this.stopAfterWarningMs
		)
			return;
		const generation = this.generation;
		this.confirming = true;
		try {
			const confirmed = this.options.confirm
				? await Promise.resolve()
						.then(this.options.confirm)
						.catch(() => false)
				: true;
			if (this.ended || generation !== this.generation) return;
			const checkedAt = this.now();
			if (checkedAt - this.lastCheck > STALL_SLEEP_GAP_MS) {
				this.progress();
				return;
			}
			if (!this.idle(checkedAt)) return;
			if (!confirmed) {
				// Unknown provider state delays the stop without clearing the warning.
				this.retryConfirmAt =
					this.now() + Math.min(30_000, this.stopAfterWarningMs);
				return;
			}
			this.close();
			this.options.onStall();
		} finally {
			this.confirming = false;
		}
	}

	close() {
		this.ended = true;
		clearInterval(this.timer);
	}
}

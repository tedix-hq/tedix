import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	AgentAdapter,
	AgentEvent,
	AgentOpenSession,
	AgentSession,
	AgentSessionSnapshot,
	AgentTurn,
} from "./agent-adapter";
import { agentFailure } from "./agent-failure";
import { AgentUnavailable, whileAgentUnavailable } from "./agent-unavailable";

/** A bounded single-consumer queue; overflow fails observation rather than losing a terminal. */
export class AgentEvents implements AsyncIterable<AgentEvent> {
	private queue: AgentEvent[] = [];
	private wake?: () => void;
	private ended = false;
	private overflow = false;
	push(event: AgentEvent) {
		if (this.ended) return;
		if (this.queue.length >= 1024) {
			this.overflow = true;
			this.end();
			return;
		}
		this.queue.push(event);
		this.wake?.();
	}
	end() {
		this.ended = true;
		this.wake?.();
	}
	async *[Symbol.asyncIterator]() {
		for (;;) {
			if (this.overflow) throw new Error("Agent event consumer fell behind");
			const event = this.queue.shift();
			if (event) yield event;
			else if (this.ended) return;
			else
				await new Promise<void>((resolve) => {
					this.wake = resolve;
				});
		}
	}
}

export class AgentRuntime {
	private pendingTurns = new WeakMap<AgentSession, string>();
	private sessionState = new WeakMap<AgentSession, { active: boolean }>();
	private cachedProbe?: {
		at: number;
		value: ReturnType<AgentAdapter["probe"]>;
	};
	constructor(
		private adapter: AgentAdapter,
		private options: {
			probeTtlMs?: number;
			wait?: (ms: number) => Promise<void>;
			retryWaits?: readonly number[];
			now?: () => number;
			silenceMs?: number;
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
		const state = { active: false };
		const activity = agentActivity(
			session.events,
			this.options.silenceMs ?? 10 * 60_000,
		);
		const managed: AgentSession = {
			events: (async function* () {
				for await (const event of activity) {
					if (event.type === "turn_started") state.active = true;
					if (event.type === "turn_terminal") state.active = false;
					yield event;
				}
			})(),
			startTurn: session.startTurn.bind(session),
			...(session.interrupt && { interrupt: session.interrupt.bind(session) }),
			recover: session.recover.bind(session),
			snapshot: session.snapshot.bind(session),
			close: session.close.bind(session),
		};
		this.sessionState.set(managed, state);
		return managed;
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
			if (delivery === "delivered") return;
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
			pending: { marker: turn.marker },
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

/** Only unexplained silence counts; open provider work and machine sleep suspend it. */
export async function* agentActivity(
	events: AsyncIterable<AgentEvent>,
	silenceMs: number,
	now = Date.now,
): AsyncIterable<AgentEvent> {
	const iterator = events[Symbol.asyncIterator]();
	let lastActivity = now();
	let active = false;
	const open = new Set<string>();
	try {
		for (;;) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const read = iterator.next();
				const silence = new Promise<never>((_, reject) => {
					const schedule = () => {
						const remaining = Math.max(0, silenceMs - (now() - lastActivity));
						const delay = Math.min(1000, remaining);
						const expected = now() + delay;
						timer = setTimeout(() => {
							// A timer that woke well after its deadline crossed a sleep/event-loop gap.
							if (now() - expected > Math.max(1000, delay * 2)) {
								lastActivity = now();
							}
							if (now() - lastActivity >= silenceMs)
								reject(new AgentUnavailable("Agent activity stopped"));
							else schedule();
						}, delay);
					};
					if (active && open.size === 0) schedule();
				});
				const next = await Promise.race([read, silence]);
				if (next.done) return;
				lastActivity = now();
				const event = next.value;
				if (event.type === "turn_started") {
					active = true;
					open.clear();
				}
				if (event.type === "turn_terminal") {
					active = false;
					open.clear();
				}
				if (
					event.type === "tool" ||
					event.type === "request" ||
					event.type === "subagent"
				) {
					const key = `${event.type}:${event.id}`;
					if (event.status === "open" || event.status === "pending")
						open.add(key);
					else open.delete(key);
				}
				yield event;
			} finally {
				clearTimeout(timer);
			}
		}
	} finally {
		void iterator.return?.().catch(() => {});
	}
}

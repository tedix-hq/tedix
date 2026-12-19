import { randomUUID } from "node:crypto";
import type {
	AgentAdapter,
	AgentOpenSession,
	AgentSession,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import type { AcpAgentRow } from "./acp-agent-row";
import type { AcpConnection } from "./acp-process";
import type { AcpStallProof } from "./acp-stall";
import type { AcpReadUsage } from "./acp-usage";
import { AgentEvents } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";
import type { LaneAgentPreparation } from "./lane-agent";

type Settings = Record<string, string | boolean>;

/** What differs between ACP agents that run Work lanes. */
export interface AcpLaneProfile {
	label: string;
	row: AcpAgentRow;
	env(): NodeJS.ProcessEnv;
	/** Lane settings as the ACP session settings the row understands. */
	settings(settings: Settings): Settings;
	validate?(open: AgentOpenSession): void;
	describe(model: string | undefined): Omit<LaneAgentPreparation, "thread">;
}

export interface AcpLaneAdapterOptions {
	/** Added to the profile's environment for the process that allocates the session. */
	env?: NodeJS.ProcessEnv;
	/** The lane's environment, read when the first turn starts its process. */
	turnEnv?: () => NodeJS.ProcessEnv | undefined;
	onPrepared?: (metadata: LaneAgentPreparation) => void;
	onSpawn?: (pid: number) => void;
	onStderr?: (chunk: Buffer) => void;
	stallProof?: AcpStallProof;
	readUsage?: AcpReadUsage;
	setupTimeoutMs?: number;
	connect?: (cwd: string, env: NodeJS.ProcessEnv) => AcpConnection;
}

/** Setup is idempotent per key: a retry after a deadline joins the same allocation. */
function idempotentSetup<T>(
	label: string,
	timeoutMs: number,
	describe: (key: string) => string | undefined,
) {
	const opening = new Map<string, Promise<T>>();
	return async (key: string, run: () => Promise<T>) => {
		let pending = opening.get(key);
		if (!pending) {
			pending = run();
			opening.set(key, pending);
			const current = pending;
			void current.catch(() => {
				if (opening.get(key) === current) opening.delete(key);
			});
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new AgentUnavailable(
									`${label} setup timed out${describe(key) ? ` ${describe(key)}` : ""}; the same allocation continues and is not repeated`,
								),
							),
						timeoutMs,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
}

/**
 * Runs a Work lane on an ACP agent. Setup allocates or checks the native
 * session in a short-lived process, before the Attempt's environment exists.
 * The first turn then reopens that session in a process with the lane's
 * environment, which serves every later turn until the adapter shuts down.
 */
export function acpLaneAdapter(
	profile: AcpLaneProfile,
	options: AcpLaneAdapterOptions = {},
): AgentAdapter & { shutdown(): Promise<void> } {
	const setupEnv = () => ({ ...profile.env(), ...options.env });
	// A cold agent start on a busy runner took over 60 s before its first reply.
	const setupTimeoutMs = options.setupTimeoutMs ?? 120_000;
	const allocators = new Map<string, AcpAgentAdapter>();
	const setup = idempotentSetup<{ sessionId: string; version: string }>(
		profile.label,
		setupTimeoutMs,
		(key) => allocators.get(key)?.setupTimeline(),
	);
	let turns: AcpAgentAdapter | undefined;
	const turnAdapter = () =>
		(turns ??= new AcpAgentAdapter(profile.row, {
			env: { ...profile.env(), ...options.turnEnv?.() },
			setupTimeoutMs,
			stallProof: options.stallProof,
			readUsage: options.readUsage,
			connect: options.connect,
		}));
	const resetTurns = async () => {
		const stopping = turns;
		turns = undefined;
		await stopping?.shutdown();
	};
	return {
		capabilities: () => ({
			...new AcpAgentAdapter(profile.row).capabilities(),
		}),
		probe: () =>
			new AcpAgentAdapter(profile.row, {
				env: setupEnv(),
				connect: options.connect,
				setupTimeoutMs: options.setupTimeoutMs,
			}).probe(),
		async openSession(open) {
			profile.validate?.(open);
			const settings = profile.settings(open.settings);
			const resume = open.resume && {
				version: 1 as const,
				sessionId: open.resume.sessionId,
				cwd: open.cwd,
				model: open.model,
				settings,
			};
			const key = resume?.sessionId ?? open.setupId ?? randomUUID();
			const prepared = await setup(key, async () => {
				// No deadline of its own: stopping this process could lose an accepted allocation.
				const allocator = new AcpAgentAdapter(profile.row, {
					env: setupEnv(),
					setupTimeoutMs: 10 * 60_000,
					connect: options.connect,
				});
				allocators.set(key, allocator);
				try {
					const session = await allocator.openSession({
						cwd: open.cwd,
						model: open.model,
						settings,
						...(resume && { resume }),
					});
					const sessionId = session.snapshot().sessionId;
					if (resume && sessionId !== resume.sessionId)
						throw new Error(
							`${profile.label} cannot reopen session ${resume.sessionId}`,
						);
					const { info } = allocator.metadata(session);
					return {
						sessionId,
						version:
							typeof info.version === "string" && info.version
								? info.version
								: "unknown",
					};
				} finally {
					allocators.delete(key);
					await allocator.shutdown();
				}
			});
			const identity = profile.describe(open.model);
			options.onPrepared?.({
				thread: { id: prepared.sessionId, cliVersion: prepared.version },
				...identity,
			});
			return laneSession(
				{
					version: 1,
					sessionId: prepared.sessionId,
					cwd: open.cwd,
					model: open.model,
					settings: open.settings,
					...(open.resume?.pending && { pending: { ...open.resume.pending } }),
				},
				settings,
				{
					turnAdapter,
					resetTurns,
					onSpawn: (pid) => options.onSpawn?.(pid),
					onStderr: (chunk) => options.onStderr?.(chunk),
					stallProof: !!options.stallProof,
				},
				{
					provider: identity.modelProvider,
					model: identity.model,
					version: prepared.version,
				},
			);
		},
		shutdown: resetTurns,
	};
}

function laneSession(
	base: AgentSessionSnapshot,
	settings: Settings,
	host: {
		turnAdapter(): AcpAgentAdapter;
		resetTurns(): Promise<void>;
		onSpawn(pid: number): void;
		onStderr(chunk: Buffer): void;
		stallProof: boolean;
	},
	identity: AgentSession["identity"],
): AgentSession {
	const events = new AgentEvents();
	let closed = false;
	let inner:
		| {
				session: AgentSession;
				adapter: AcpAgentAdapter;
				detach(): Promise<void>;
		  }
		| undefined;
	let attaching: Promise<NonNullable<typeof inner>> | undefined;
	const child = () => inner && inner.adapter.metadata(inner.session).child;
	const attach = (pending?: AgentSessionSnapshot["pending"]) =>
		(attaching ??= (async () => {
			const adapter = host.turnAdapter();
			const session = await adapter.openSession({
				cwd: base.cwd,
				model: base.model,
				settings,
				resume: {
					version: 1,
					sessionId: base.sessionId,
					cwd: base.cwd,
					model: base.model,
					settings,
					...(pending && { pending }),
				},
			});
			if (closed) {
				await session.close();
				throw new Error("Agent session is closed");
			}
			const stderr = adapter.metadata(session).child?.stderr;
			stderr?.on("data", host.onStderr);
			void (async () => {
				for await (const event of session.events) events.push(event);
			})().catch(() => events.end());
			inner = {
				session,
				adapter,
				detach: () => {
					stderr?.off("data", host.onStderr);
					return session.close();
				},
			};
			return inner;
		})().catch((error) => {
			attaching = undefined;
			throw error;
		}));
	const ready = async (pending?: AgentSessionSnapshot["pending"]) => {
		if (closed) throw new Error("Agent session is closed");
		const running = child();
		if (running && (running.exitCode !== null || running.signalCode !== null)) {
			// The process that served earlier turns is gone; the next one reopens the session.
			await inner!.detach();
			inner = undefined;
			attaching = undefined;
			await host.resetTurns();
		}
		const attached = await attach(pending);
		const pid = child()?.pid;
		if (pid) host.onSpawn(pid);
		return attached.session;
	};
	events.push({ type: "session_status", status: "ready" });
	return {
		events,
		identity,
		async startTurn(turn) {
			await (await ready()).startTurn(turn);
		},
		async interrupt() {
			await inner?.session.interrupt?.();
		},
		turnProcessId: () => inner?.session.turnProcessId?.(),
		...(host.stallProof && {
			confirmStallSafe: async () =>
				(await inner?.session.confirmStallSafe?.()) ?? false,
		}),
		async recover(marker, turnId, replayed) {
			const session = await ready(
				base.pending?.marker === marker
					? base.pending
					: {
							marker,
							...(turnId && { turnId }),
							...(replayed && { replayed }),
						},
			);
			return session.recover(marker, turnId, replayed);
		},
		snapshot: () => {
			const pending = inner?.session.snapshot().pending ?? base.pending;
			return structuredClone({
				...base,
				...(pending ? { pending } : {}),
			});
		},
		async close() {
			if (closed) return;
			closed = true;
			// Observation stops; the turn process keeps serving until shutdown.
			await inner?.detach();
			events.end();
		},
	};
}

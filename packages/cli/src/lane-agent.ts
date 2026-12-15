import { randomUUID } from "node:crypto";
import type { LaneExecutionSettings } from "@tedix/api-contract/schemas/runner-routing";
import type {
	AgentAdapter,
	AgentEvent,
	AgentSessionSnapshot,
} from "./agent-adapter";
import { AgentRuntime, type StallCallbacks } from "./agent-runtime";
import { claudeAdapter } from "./claude-agent-adapter";
import { codexAdapter } from "./codex-agent-adapter";
import { agentTraits } from "./agent-traits";
import type { CodexProviderRequest } from "./codex-lane-thread";
import { cursorAdapter } from "./cursor-agent-adapter";
import {
	openCodeAdapter,
	type OpenCodeAdapterOptions,
	type OpenCodeStallState,
} from "./opencode-agent-adapter";

export type LaneAgentPreparation = {
	thread: { id: string; cliVersion: string; path?: string };
	model: string;
	modelProvider: string;
};

/**
 * A native turn's terminal result. The dispatcher stores it with the turn's
 * marker so a restart replays the result instead of sending the brief again.
 */
export type LaneAgentTurnResult = {
	marker: string;
	event: Extract<AgentEvent, { type: "turn_terminal" }>;
	message?: string;
};

type TurnHooks = {
	env: NodeJS.ProcessEnv;
	stateDirectory?: string;
	onSpawn: (pid: number) => void;
	onStderr: (chunk: Buffer) => void;
	onLine: (line: string) => void;
	onNotification: (method: string, params: Record<string, unknown>) => void;
	/** Every adapter event of the turn, for executors whose telemetry is not read from output lines. */
	onEvent?: (event: AgentEvent) => void;
	onRequest?: (request: CodexProviderRequest) => boolean;
	/** OpenCode's persisted-session proof read before a stall stop. */
	onStallCheck?: (state: OpenCodeStallState) => void;
	stall?: StallCallbacks;
};

/** The executable of each local agent that runs behind an AgentAdapter. */
export function laneAgentExecutable(executor: string): string | undefined {
	const program = agentTraits(executor).program;
	return program?.nativeAdapter ? program.resolve() : undefined;
}

export async function prepareLaneAgent(
	executor: string,
	cwd: string,
	executable: string,
	model?: string,
	resume?: string,
	env?: NodeJS.ProcessEnv,
	settings?: LaneExecutionSettings,
	tuning: Pick<OpenCodeAdapterOptions, "inspectStall"> & {
		wait?: (ms: number) => Promise<void>;
		setupTimeoutMs?: number;
	} = {},
) {
	const prepared: { metadata?: LaneAgentPreparation } = {};
	let hooks: TurnHooks | undefined;
	const common = {
		executable,
		env,
		onPrepared: (metadata: LaneAgentPreparation) => {
			prepared.metadata = metadata;
		},
		onSpawn: (pid: number) => hooks?.onSpawn(pid),
	};
	const structuredResult = agentTraits(executor).schemaResult;
	const turnProcess = {
		...common,
		...(tuning.setupTimeoutMs !== undefined && {
			requestTimeoutMs: tuning.setupTimeoutMs,
		}),
		turnEnv: () => hooks?.env,
		turnDirectory: () => hooks?.stateDirectory,
		onStderr: (chunk: Buffer) => hooks?.onStderr(chunk),
		onLine: (line: string) => hooks?.onLine(line),
	};
	const acp = {
		...common,
		...(tuning.setupTimeoutMs !== undefined && {
			setupTimeoutMs: tuning.setupTimeoutMs,
		}),
		turnEnv: () => hooks?.env,
		onStderr: (chunk: Buffer) => hooks?.onStderr(chunk),
	};
	const adapters = {
		codex: () =>
			codexAdapter({
				...common,
				...(tuning.setupTimeoutMs !== undefined && {
					requestTimeoutMs: tuning.setupTimeoutMs,
				}),
				onRequest: (request) => hooks?.onRequest?.(request) ?? false,
				onNotification: (...args) => hooks?.onNotification(...args),
				onStderr: (chunk) => hooks?.onStderr(chunk),
			}),
		"claude-code": () => claudeAdapter(turnProcess),
		opencode: () =>
			openCodeAdapter({
				...acp,
				...(tuning.inspectStall && { inspectStall: tuning.inspectStall }),
				onStallCheck: (state) => hooks?.onStallCheck?.(state),
			}),
		cursor: () => cursorAdapter(acp),
	};
	if (!Object.hasOwn(adapters, executor))
		throw new Error(`No native agent adapter for ${executor}`);
	const adapter: AgentAdapter & { shutdown?(): Promise<void> } =
		adapters[executor as keyof typeof adapters]();
	const runtime = new AgentRuntime(adapter, { wait: tuning.wait });
	const flatSettings = {
		...settings?.permission,
		...(settings?.effort && { effort: settings.effort }),
	} as Record<string, string | boolean>;
	const session = await runtime.openSession({
		cwd,
		model,
		settings: flatSettings,
		...(resume && {
			resume: {
				version: 1,
				cwd,
				model,
				sessionId: resume,
				settings: flatSettings,
			},
		}),
	});
	const shutdown = async () => {
		await session.close();
		await adapter.shutdown?.();
	};
	if (!prepared.metadata) {
		await shutdown();
		throw new Error("Native adapter did not report its session metadata");
	}
	const events = session.events[Symbol.asyncIterator]();
	const agent = {
		structuredResult,
		// The provider approval bridge speaks Codex's request shape only.
		approvals: structuredResult && adapter.capabilities().approvals,
		interrupt: () => runtime.interrupt(session),
		steer:
			session.steer &&
			((text: string, marker: string) => session.steer!({ text, marker })),
		close: shutdown,
		async turn(input: {
			text: string;
			outputSchema?: object;
			pending?: NonNullable<AgentSessionSnapshot["pending"]>;
			canContinue?: () => boolean;
			checkpoint: (snapshot: AgentSessionSnapshot) => void;
			onStarted: () => void;
			hooks: TurnHooks;
		}): Promise<LaneAgentTurnResult> {
			hooks = input.hooks;
			runtime.watchSession(session, hooks.stall);
			let marker = input.pending?.marker ?? randomUUID();
			const start = (text: string, replayed?: true) =>
				runtime.startTurn(
					session,
					{ text, marker, replayed, outputSchema: input.outputSchema },
					async (snapshot) => input.checkpoint(snapshot),
				);
			try {
				if (input.pending) {
					const delivery = await runtime.read(() =>
						session.recover(
							marker,
							input.pending?.turnId,
							input.pending?.replayed,
						),
					);
					if (
						delivery === "resend" &&
						!input.pending.replayed &&
						input.canContinue?.()
					) {
						marker = randomUUID();
						await start(
							`The runner restarted during the request below. Continue it in this session. Check what already happened before repeating any action, and return the requested final result.

${input.text}`,
							true,
						);
					} else if (delivery !== "delivered")
						throw new Error(
							"Native agent delivery is unconfirmed; the brief was not sent again",
						);
				} else await start(input.text);
				let message: string | undefined;
				for (;;) {
					const next = await events.next();
					if (next.done)
						throw new Error(
							"Native agent disconnected before reporting its result",
						);
					const event = next.value;
					input.hooks.onEvent?.(event);
					if (event.type === "session_status" && event.status === "running")
						input.onStarted();
					if (
						event.type === "message" &&
						event.role === "assistant" &&
						event.phase !== "commentary"
					)
						message = event.text;
					if (event.type !== "turn_terminal") continue;
					if (
						marker === input.pending?.marker &&
						event.status === "interrupted" &&
						event.recovered &&
						!message &&
						input.canContinue?.()
					) {
						// The provider ended the old turn. Continue from its history
						// under a new checkpoint before sending another prompt.
						marker = randomUUID();
						await start(
							"The runner restarted and the previous turn ended before producing a final answer. Continue the interrupted request using this thread and checkout. Check what already happened before repeating any action, and return the requested final result.",
						);
						continue;
					}
					return { marker, event, message };
				}
			} finally {
				runtime.watchSession(session, undefined);
				hooks = undefined;
			}
		},
	};
	return { ...prepared.metadata, agent };
}

export type LaneAgent = Awaited<ReturnType<typeof prepareLaneAgent>>["agent"];

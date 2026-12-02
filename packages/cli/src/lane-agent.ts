import { randomUUID } from "node:crypto";
import type { LaneExecutionSettings } from "@tedix/api-contract/schemas/runner-policy";
import type { AgentSessionSnapshot } from "./agent-adapter";
import { AgentRuntime, type StallCallbacks } from "./agent-runtime";
import { claudeAdapter } from "./claude-agent-adapter";
import { codexAdapter } from "./codex-agent-adapter";
import type { CodexProviderRequest } from "./codex-lane-thread";

export type LaneAgentPreparation = {
	thread: { id: string; cliVersion: string; path?: string };
	model: string;
	modelProvider: string;
};

type TurnHooks = {
	env: NodeJS.ProcessEnv;
	stateDirectory?: string;
	onSpawn: (pid: number) => void;
	onStderr: (chunk: Buffer) => void;
	onLine: (line: string) => void;
	onNotification: (method: string, params: Record<string, unknown>) => void;
	onRequest?: (request: CodexProviderRequest) => boolean;
	stall?: StallCallbacks;
};

export const laneAgentExecutables: Partial<Record<string, string>> = {
	codex: "codex",
	"claude-code": "claude",
};

export async function prepareLaneAgent(
	executor: string,
	cwd: string,
	executable: string,
	model?: string,
	resume?: string,
	env?: NodeJS.ProcessEnv,
	settings?: LaneExecutionSettings,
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
	const structuredResult = executor === "codex";
	const adapter = structuredResult
		? codexAdapter({
				...common,
				onRequest: (request) => hooks?.onRequest?.(request) ?? false,
				onNotification: (...args) => hooks?.onNotification(...args),
				onStderr: (chunk) => hooks?.onStderr(chunk),
			})
		: claudeAdapter({
				...common,
				turnEnv: () => hooks?.env,
				turnDirectory: () => hooks?.stateDirectory,
				onStderr: (chunk) => hooks?.onStderr(chunk),
				onLine: (line) => hooks?.onLine(line),
			});
	const runtime = new AgentRuntime(adapter);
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
	if (!prepared.metadata) {
		await session.close();
		throw new Error("Native adapter did not report its session metadata");
	}
	const events = session.events[Symbol.asyncIterator]();
	const agent = {
		structuredResult,
		approvals: adapter.capabilities().approvals,
		interrupt: () => runtime.interrupt(session),
		steer:
			session.steer &&
			((text: string, marker: string) => session.steer!({ text, marker })),
		close: () => session.close(),
		async turn(input: {
			text: string;
			outputSchema?: object;
			pending?: NonNullable<AgentSessionSnapshot["pending"]>;
			checkpoint: (snapshot: AgentSessionSnapshot) => void;
			onStarted: () => void;
			hooks: TurnHooks;
		}) {
			hooks = input.hooks;
			runtime.watchSession(session, hooks.stall);
			const marker = input.pending?.marker ?? randomUUID();
			try {
				if (input.pending) {
					const delivery = await runtime.read(() =>
						session.recover(marker, input.pending?.turnId),
					);
					if (delivery !== "delivered")
						throw new Error(
							"Native agent delivery is unconfirmed; the brief was not sent again",
						);
				} else {
					await runtime.startTurn(
						session,
						{ text: input.text, marker, outputSchema: input.outputSchema },
						async (snapshot) => input.checkpoint(snapshot),
					);
				}
				let message: string | undefined;
				for (;;) {
					const next = await events.next();
					if (next.done)
						throw new Error(
							"Native agent disconnected before reporting its result",
						);
					const event = next.value;
					if (event.type === "session_status" && event.status === "running")
						input.onStarted();
					if (
						event.type === "message" &&
						event.role === "assistant" &&
						event.phase !== "commentary"
					)
						message = event.text;
					if (event.type === "turn_terminal") return { event, message };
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

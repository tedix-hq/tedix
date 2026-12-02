import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AgentAdapter } from "./agent-adapter";
import { agentProcess } from "./agent-process";
import {
	agentExecutionSettings,
	executionFlags,
} from "./lane-execution-settings";
import { openCodeLaneEnv } from "./opencode-lane-env";
import { createOpenCodeLaneThread } from "./opencode-lane-thread";
import {
	idempotentSetup,
	turnProcessSession,
	type TurnProtocol,
} from "./turn-process-session";

/**
 * A finished OpenCode turn can leave `opencode run` alive only to wait on its
 * background tasks. A final step_finish followed by background_wait and no
 * further event for this long ends the turn like a normal exit.
 */
export const OPENCODE_BACKGROUND_WAIT_IDLE_MS = 5 * 60_000;

export type OpenCodeStallState = "clean" | "settled" | "unknown";

/** Reads OpenCode's persisted session to prove the stalled message has no open work. */
export function openCodeExportStallState(
	value: unknown,
	sessionKey: string,
	messageId: string,
): OpenCodeStallState {
	if (
		!isRecord(value) ||
		!isRecord(value.info) ||
		value.info.id !== sessionKey ||
		!Array.isArray(value.messages)
	)
		return "unknown";

	const latest = value.messages.at(-1);
	if (
		!isRecord(latest) ||
		latest.id !== messageId ||
		latest.type !== "assistant"
	)
		return "unknown";

	let usedTool = false;
	for (let index = value.messages.length - 1; index >= 0; index--) {
		const message = value.messages[index];
		if (!isRecord(message)) return "unknown";
		if (message.type === "user") break;
		if (message.type !== "assistant" || !Array.isArray(message.content))
			return "unknown";
		for (const part of message.content) {
			if (!isRecord(part)) return "unknown";
			if (part.type === "text" || part.type === "reasoning") continue;
			if (
				part.type !== "tool" ||
				!isRecord(part.state) ||
				!["completed", "error"].includes(String(part.state.status))
			)
				return "unknown";
			usedTool = true;
		}
	}
	return usedTool ? "settled" : "clean";
}

async function exportStallState(
	executable: string,
	sessionKey: string,
	messageId: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
): Promise<OpenCodeStallState> {
	const result = await agentProcess(
		executable,
		["session", "export", sessionKey],
		{ env, cwd, timeoutMs: 10_000, maxOutputBytes: 16 * 1024 * 1024 },
	);
	if (result.error || result.status !== 0) return "unknown";
	try {
		return openCodeExportStallState(
			JSON.parse(result.stdout),
			sessionKey,
			messageId,
		);
	} catch {
		return "unknown";
	}
}

export interface OpenCodeAdapterOptions {
	executable?: string;
	onPrepared?: (
		metadata: Awaited<ReturnType<typeof createOpenCodeLaneThread>>,
	) => void;
	turnEnv?: () => NodeJS.ProcessEnv | undefined;
	turnDirectory?: () => string | undefined;
	onSpawn?: (pid: number) => void;
	onLine?: (line: string) => void;
	onStderr?: (chunk: Buffer) => void;
	/** The persisted-session proof behind a stall stop, for the caller's recovery choice. */
	onStallCheck?: (state: OpenCodeStallState) => void;
	inspectStall?: (input: {
		executable: string;
		sessionKey: string;
		messageId: string;
	}) => Promise<OpenCodeStallState>;
	backgroundWaitIdleMs?: number;
	requestTimeoutMs?: number;
	setupTimeoutMs?: number;
	pollMs?: number;
	prepare?: typeof createOpenCodeLaneThread;
}

type OpenCodeTurn = {
	messageId?: string;
	/** Stall timing starts with the provider's first step, as it always has. */
	started: boolean;
	complete: boolean;
	events: number;
	backgroundWait?: { at: number; event: number };
	foreign: boolean;
	streamError?: string;
	finalMessageId?: string;
	finalText: string;
};

/** OpenCode runs one `opencode run --session` process per turn on a server-allocated session. */
export function openCodeAdapter(
	options: OpenCodeAdapterOptions = {},
): AgentAdapter {
	const executable = options.executable ?? "opencode";
	const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
	const setup = idempotentSetup<
		Awaited<ReturnType<typeof createOpenCodeLaneThread>>
	>("OpenCode", options.setupTimeoutMs ?? 120_000);
	const env = () => ({
		...(options.turnEnv?.() ?? openCodeLaneEnv()),
		OPENCODE_DISABLE_AUTOUPDATE: "true",
	});
	return {
		capabilities: () => ({
			resume: "native",
			interrupt: true,
			steering: false,
			longLivedProcess: false,
			pushesStatus: true,
			terminalStatusQuality: "weak",
			approvals: false,
		}),
		async probe() {
			const result = await agentProcess(executable, ["--version"], {
				timeoutMs: requestTimeoutMs,
			});
			return {
				installed: !result.error && result.status === 0,
				signedIn: null,
				models: null,
				quota: null,
			};
		},
		async openSession(open) {
			const model = open.model ?? "";
			const resume = open.resume?.sessionId;
			const prepared = await setup(resume ?? open.setupId ?? "", () =>
				(options.prepare ?? createOpenCodeLaneThread)(
					open.cwd,
					model,
					resume,
					executable,
					requestTimeoutMs,
				),
			);
			options.onPrepared?.(prepared);
			const sessionId = prepared.thread.id;
			const settings = agentExecutionSettings(open.settings);
			const idleMs =
				options.backgroundWaitIdleMs ?? OPENCODE_BACKGROUND_WAIT_IDLE_MS;
			const protocol: TurnProtocol<OpenCodeTurn> = {
				label: "OpenCode",
				command: (text) => ({
					args: [
						"run",
						"--format",
						"json",
						"--model",
						model,
						...executionFlags("opencode", settings),
						"--session",
						sessionId,
					],
					stdin: text,
				}),
				env,
				start: () => ({
					started: false,
					complete: false,
					events: 0,
					foreign: false,
					finalText: "",
				}),
				event(state, event, turnId, push) {
					state.events++;
					if (
						typeof event.sessionID === "string" &&
						event.sessionID !== sessionId &&
						!state.foreign
					) {
						state.foreign = true;
						return "stop";
					}
					const part = isRecord(event.part) ? event.part : {};
					switch (event.type) {
						case "error":
							state.streamError = JSON.stringify(event.error ?? event).slice(
								-24000,
							);
							break;
						case "step_start":
							state.started = true;
							state.messageId =
								typeof part.messageID === "string" ? part.messageID : undefined;
							state.complete = false;
							break;
						case "step_finish":
							state.complete = part.reason !== "tool-calls";
							break;
						case "background_wait":
							state.backgroundWait = { at: Date.now(), event: state.events };
							break;
						case "text": {
							if (state.streamError || typeof part.text !== "string") break;
							const messageId =
								typeof part.messageID === "string" ? part.messageID : undefined;
							if (messageId !== state.finalMessageId) state.finalText = "";
							state.finalMessageId = messageId;
							state.finalText = (state.finalText + part.text).slice(-24000);
							push({
								type: "message",
								turnId,
								role: "assistant",
								text: part.text,
							});
							break;
						}
						case "tool_use": {
							const id = part.callID ?? part.id;
							const status = isRecord(part.state)
								? part.state.status
								: undefined;
							push({
								type: "tool",
								turnId,
								id: typeof id === "string" ? id : "unknown",
								status:
									status === "completed" || status === "error"
										? "closed"
										: "open",
								name: typeof part.tool === "string" ? part.tool : "tool",
							});
							break;
						}
						case "permission.asked":
						case "permission_asked":
						case "permission.replied":
						case "permission_replied": {
							const permission = isRecord(event.properties)
								? event.properties
								: isRecord(event.data)
									? event.data
									: event;
							const id =
								permission.requestID ??
								permission.permissionID ??
								permission.id;
							push({
								type: "request",
								turnId,
								id: typeof id === "string" ? id : "opencode",
								status: String(event.type).endsWith("asked")
									? "pending"
									: "resolved",
							});
							break;
						}
					}
					return undefined;
				},
				exit(state, status) {
					if (state.foreign)
						return {
							status: "failed",
							message:
								"OpenCode session identity differs from the admitted session",
						};
					if (state.streamError)
						return { status: "failed", message: state.streamError };
					// A restarted runner did not see the exit code; only a finished turn with an answer counts.
					if (status === null)
						return state.complete && state.finalText.trim()
							? { status: "completed" }
							: {
									status: "failed",
									message: "OpenCode stopped before its turn finished",
								};
					return status === 0
						? { status: "completed" }
						: { status: "failed", message: `OpenCode exited with ${status}` };
				},
				working: (state) => state.started && !state.complete,
				lingering: (state, now) =>
					state.complete &&
					state.backgroundWait?.event === state.events &&
					now - state.backgroundWait.at >= idleMs,
				async confirmStallSafe(state) {
					if (!state.messageId) return false;
					const proof = options.inspectStall
						? await options.inspectStall({
								executable,
								sessionKey: sessionId,
								messageId: state.messageId,
							})
						: await exportStallState(
								executable,
								sessionId,
								state.messageId,
								env(),
								open.cwd,
							);
					options.onStallCheck?.(proof);
					return proof !== "unknown";
				},
			};
			return turnProcessSession(
				sessionId,
				open,
				protocol,
				{
					executable,
					directory: () =>
						options.turnDirectory?.() ??
						join(
							process.env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
							"agent-turns",
							"opencode",
							sessionId,
						),
					pollMs: options.pollMs,
					onSpawn: (pid) => options.onSpawn?.(pid),
					onLine: (line) => options.onLine?.(line),
					onStderr: (chunk) => options.onStderr?.(chunk),
				},
				{
					provider: prepared.modelProvider,
					model: prepared.model,
					version: prepared.thread.cliVersion,
				},
			);
		},
	};
}

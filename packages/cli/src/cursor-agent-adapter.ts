import { homedir } from "node:os";
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AgentAdapter } from "./agent-adapter";
import { agentProcess } from "./agent-process";
import { createCursorLaneThread } from "./cursor-lane-thread";
import { laneChildEnv } from "./lane-child-env";
import {
	agentExecutionSettings,
	executionFlags,
} from "./lane-execution-settings";
import {
	idempotentSetup,
	turnProcessSession,
	type TurnProtocol,
} from "./turn-process-session";

export interface CursorAdapterOptions {
	executable?: string;
	onPrepared?: (
		metadata: Awaited<ReturnType<typeof createCursorLaneThread>>,
	) => void;
	turnEnv?: () => NodeJS.ProcessEnv | undefined;
	turnDirectory?: () => string | undefined;
	onSpawn?: (pid: number) => void;
	onLine?: (line: string) => void;
	onStderr?: (chunk: Buffer) => void;
	requestTimeoutMs?: number;
	setupTimeoutMs?: number;
	pollMs?: number;
}

type CursorTurn = { streamError?: string };

function assistantText(content: unknown) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => isRecord(part) && part.type === "text")
		.map((part) => String((part as { text?: unknown }).text ?? ""))
		.join("");
}

/** Cursor runs one `agent -p --resume` process per turn on a chat created before any turn. */
export function cursorAdapter(
	options: CursorAdapterOptions = {},
): AgentAdapter {
	const executable = options.executable ?? "agent";
	const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
	const setup = idempotentSetup<
		Awaited<ReturnType<typeof createCursorLaneThread>>
	>("Cursor", options.setupTimeoutMs ?? 120_000);
	return {
		capabilities: () => ({
			resume: "native",
			interrupt: true,
			steering: false,
			longLivedProcess: false,
			pushesStatus: true,
			terminalStatusQuality: "strong",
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
			const resume = open.resume?.sessionId;
			const prepared = await setup(resume ?? open.setupId ?? "", () =>
				createCursorLaneThread(
					open.cwd,
					open.model ?? "",
					resume,
					executable,
					requestTimeoutMs,
				),
			);
			options.onPrepared?.(prepared);
			const sessionId = prepared.thread.id;
			const settings = agentExecutionSettings(open.settings);
			const protocol: TurnProtocol<CursorTurn> = {
				label: "Cursor",
				command: (text) => ({
					args: [
						"-p",
						"--output-format",
						"stream-json",
						"--resume",
						sessionId,
						"--workspace",
						open.cwd,
						"--trust",
						...executionFlags("cursor", settings),
						...(open.model ? ["--model", open.model] : []),
						text,
					],
				}),
				env: () => ({ ...laneChildEnv(), ...options.turnEnv?.() }),
				start: () => ({}),
				event(state, event, turnId, push) {
					const message = isRecord(event.message) ? event.message : {};
					if (event.type === "assistant" || event.type === "user")
						for (const part of Array.isArray(message.content)
							? message.content
							: []) {
							if (!isRecord(part)) continue;
							if (part.type === "tool_use" && typeof part.id === "string")
								push({
									type: "tool",
									turnId,
									id: part.id,
									status: "open",
									name: typeof part.name === "string" ? part.name : "tool",
								});
							if (
								part.type === "tool_result" &&
								typeof part.tool_use_id === "string"
							)
								push({
									type: "tool",
									turnId,
									id: part.tool_use_id,
									status: "closed",
									name: "tool_result",
								});
						}
					if (event.type === "assistant") {
						const text = assistantText(message.content);
						if (text)
							push({ type: "message", turnId, role: "assistant", text });
					}
					if (event.type === "tool_call" && typeof event.call_id === "string") {
						const name = event.name ?? event.tool ?? event.tool_name;
						push({
							type: "tool",
							turnId,
							id: event.call_id,
							status: event.subtype === "completed" ? "closed" : "open",
							name: typeof name === "string" ? name : "tool",
						});
					}
					if (event.type === "error")
						state.streamError = JSON.stringify(event.error ?? event).slice(
							-24000,
						);
					if (event.type !== "result") return undefined;
					if (event.is_error)
						return {
							status: "failed",
							message: JSON.stringify(event.error ?? event).slice(-24000),
						};
					return state.streamError
						? { status: "failed", message: state.streamError }
						: { status: "completed" };
				},
				exit(state, status) {
					if (state.streamError)
						return { status: "failed", message: state.streamError };
					if (status === 0) return { status: "completed" };
					return {
						status: "failed",
						message:
							status === null
								? "Cursor stopped before reporting its result"
								: `Cursor exited with ${status}`,
					};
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
							"cursor",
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

import { heavyCommand } from "./utility-clamp";
import { AgentUnavailable } from "./agent-unavailable";
import type { LaneExecutionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { executionFlags } from "./lane-execution-settings";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { laneChildEnv } from "./lane-child-env";

export class CodexRequestRejected extends Error {}

const clientInfo = { name: "tedix-lane-dispatcher", version: "1" };
export const CODEX_LANE_CONFIG_ARG =
	'shell_environment_policy.set.TEDIX_LANE_LOG="1"';

export interface CodexProviderRequest {
	id: string | number;
	method: string;
	params: Record<string, unknown>;
	/** One-shot live callback to the exact JSON-RPC request; returns false if already answered or transport closed. */
	respond: (result: unknown) => boolean;
	/** One-shot live error callback; returns false if already answered or transport closed. */
	reject: (code: number, message: string) => boolean;
}

export function codexAppServer(
	executable: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	settings: LaneExecutionSettings,
	requestTimeoutMs = 15_000,
) {
	const relay = env.TEDIX_CODEX_ATTEMPT_RELAY_URL;
	const child = spawn(
		...heavyCommand(
			executable,
			[
				"app-server",
				"--stdio",
				"-c",
				CODEX_LANE_CONFIG_ARG,
				...(relay
					? [
							"-c",
							'model_provider="tedix-attempt"',
							"-c",
							`model_providers.tedix-attempt={name="Tedix Attempt",base_url=${JSON.stringify(relay)},env_key="OPENAI_API_KEY",wire_api="responses"}`,
						]
					: []),
				...executionFlags("codex", settings),
			],
			{ cwd, env: { ...process.env, ...env } },
		),
		{
			cwd,
			env: { ...laneChildEnv(), ...env },
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	const lines = createInterface({ input: child.stdout });
	const pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	let closed: Error | undefined;
	let onExit: ((error: Error) => void) | undefined;
	let onNotification:
		| ((method: string, params: Record<string, unknown>) => void)
		| undefined;
	let onRequest: ((request: CodexProviderRequest) => boolean) | undefined;
	const disconnect = (error: Error) => {
		closed ??= error;
		for (const request of pending.values()) request.reject(error);
		onExit?.(error);
	};
	child.on("error", disconnect);
	child.on("close", () => disconnect(new Error("Codex app-server closed")));
	child.stdin.on("error", disconnect);
	const send = (message: object) => {
		if (closed || child.stdin.destroyed || !child.stdin.writable) return false;
		try {
			return child.stdin.write(`${JSON.stringify(message)}\n`);
		} catch {
			return false;
		}
	};
	lines.on("line", (line) => {
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(message)) return;
		if (typeof message.method === "string") {
			if (message.id !== undefined) {
				const requestId =
					typeof message.id === "number" || typeof message.id === "string"
						? message.id
						: null;
				if (requestId !== null && onRequest) {
					let answered = false;
					const handled = onRequest({
						id: requestId,
						method: message.method,
						params: isRecord(message.params) ? message.params : {},
						respond: (result) => {
							if (answered || closed) return false;
							answered = true;
							return send({ id: requestId, result });
						},
						reject: (code, errorMessage) => {
							if (answered || closed) return false;
							answered = true;
							return send({
								id: requestId,
								error: { code, message: errorMessage },
							});
						},
					});
					if (handled) return;
				}
				// Unhandled interactive requests fail closed immediately.
				send({
					id: message.id,
					error: {
						code: -32601,
						message: "Interactive requests are unavailable",
					},
				});
			} else if (isRecord(message.params)) {
				onNotification?.(message.method, message.params);
			}
			return;
		}
		if (typeof message.id !== "number") return;
		const request = pending.get(message.id);
		if (message.error)
			request?.reject(new CodexRequestRejected(JSON.stringify(message.error)));
		else request?.resolve(message.result);
	});
	let id = 0;
	const call = async (
		method: string,
		params: object,
		timeoutMs = requestTimeoutMs,
	) => {
		if (closed) throw closed;
		const key = ++id;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await new Promise<unknown>((resolve, reject) => {
				pending.set(key, { resolve, reject });
				timer = setTimeout(
					() => reject(new AgentUnavailable(`Codex ${method} timed out`)),
					timeoutMs,
				);
				send({ id: key, method, params });
			});
		} finally {
			clearTimeout(timer);
			pending.delete(key);
		}
	};
	return {
		child,
		call,
		get closed() {
			return !!closed;
		},
		listen(
			notification: typeof onNotification,
			exit?: typeof onExit,
			request?: typeof onRequest,
		) {
			onNotification = notification;
			onExit = exit;
			onRequest = request;
		},
		async initialize(timeoutMs = requestTimeoutMs) {
			await call(
				"initialize",
				{
					clientInfo,
				},
				timeoutMs,
			);
			send({ method: "initialized" });
		},
		close() {
			disconnect(new Error("Codex app-server was closed"));
			lines.close();
			if (child.pid && child.exitCode === null && child.signalCode === null) {
				const group = -child.pid;
				try {
					process.kill(group, "SIGTERM");
				} catch {}
				// An app-server stuck in start-up can ignore SIGTERM; it must not
				// outlive the start that gave up on it.
				const kill = setTimeout(() => {
					try {
						process.kill(group, "SIGKILL");
					} catch {}
				}, 2000);
				kill.unref();
				child.once("exit", () => clearTimeout(kill));
			}
		},
	};
}

export const textInput = (text: string) => [
	{ type: "text", text, text_elements: [] },
];

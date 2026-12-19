import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { LocalChatServerSchema } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	MACHINE_TOOL_RESULT_MAX_CHARS,
} from "@tedix/api-contract/schemas/machine-constants";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { laneChildEnv } from "./lane-child-env";
import {
	configuredLocalServers,
	localServerModels,
} from "./local-model-servers";

/** Settings that would send the turn through an API key or another cloud instead of the subscription. */
const NON_SUBSCRIPTION_ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_BEDROCK_BASE_URL",
	"ANTHROPIC_VERTEX_BASE_URL",
	"CLAUDE_CODE_USE_BEDROCK",
	"CLAUDE_CODE_USE_VERTEX",
	"CLAUDE_CODE_USE_FOUNDRY",
] as const;

/** The environment a chat turn runs in: the owner's Claude sign-in, never an API key. */
export function chatTurnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const child = laneChildEnv(env);
	for (const name of NON_SUBSCRIPTION_ENV) delete child[name];
	return child;
}

/** Whether a `claude` command is on this machine's PATH. */
export function claudeInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env.PATH ?? "").split(delimiter).some((folder) => {
		if (!folder) return false;
		try {
			accessSync(join(folder, "claude"), constants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}

/**
 * Answer one chat turn with Claude Code signed in on this machine, in print
 * mode with no tools, no MCP servers and no saved session. The turn is
 * refused unless Claude reports it runs on the owner's subscription sign-in
 * (`apiKeySource: "none"`), so a turn never spends an API key.
 */
export function answerChatTurnWithClaude(
	turn: { system: string; prompt: string },
	options: {
		env?: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		command?: string;
		timeoutMs?: number;
	} = {},
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			options.command ?? "claude",
			[
				"-p",
				"--output-format",
				"stream-json",
				"--verbose",
				"--tools",
				"",
				"--strict-mcp-config",
				"--no-session-persistence",
				"--system-prompt",
				turn.system,
			],
			{
				cwd: tmpdir(),
				env: chatTurnEnv(options.env ?? process.env),
				stdio: ["pipe", "pipe", "ignore"],
			},
		);
		let settled = false;
		const finish = (error: Error | null, text?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", abort);
			if (child.exitCode === null) child.kill("SIGKILL");
			if (error) reject(error);
			else resolve(text ?? "");
		};
		const abort = () => finish(new Error("The chat turn was stopped"));
		const timer = setTimeout(
			() => finish(new Error("Claude Code took too long to answer")),
			options.timeoutMs ?? MACHINE_CHAT_TURN_ANSWER_WINDOW_MS - 60_000,
		);
		options.signal?.addEventListener("abort", abort, { once: true });
		child.on("error", (error) =>
			finish(
				new Error(
					(error as NodeJS.ErrnoException).code === "ENOENT"
						? "Claude Code is not installed on this computer"
						: `Claude Code did not start: ${error.message}`,
				),
			),
		);
		child.on("close", () =>
			finish(new Error("Claude Code stopped without an answer")),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(turn.prompt);
		const lines = createInterface({ input: child.stdout });
		lines.on("line", (line) => {
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (!isRecord(event)) return;
			if (event.type === "system" && event.subtype === "init") {
				if (event.apiKeySource !== "none")
					finish(
						new Error(
							"Claude Code on this computer is set up with an API key, not a Claude subscription sign-in, so it did not answer. Remove the key from its settings and sign in with `claude`.",
						),
					);
				return;
			}
			if (event.type !== "result") return;
			const text = typeof event.result === "string" ? event.result : "";
			if (event.is_error === true || event.subtype !== "success")
				finish(
					new Error(
						/log ?in|sign ?in|auth/i.test(text)
							? "Claude Code is not signed in on this computer; run `claude` and sign in"
							: `Claude Code could not answer: ${text.slice(0, 300) || "no reason was given"}`,
					),
				);
			else finish(null, text);
		});
	});
}

/** Only the two loopback endpoints can receive a chat transcript. */
export async function answerChatTurnWithLocalModel(
	turn: { system: string; prompt: string; server: string; model: string },
	options: {
		env?: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		onText?: (text: string) => void;
		fetch?: typeof fetch;
	} = {},
): Promise<string> {
	const name = LocalChatServerSchema.parse(turn.server);
	const server = configuredLocalServers(options.env).find(
		({ id }) => id === name,
	);
	if (!server) throw new Error("This local model server is unavailable");
	const endpoint = new URL(server.url);
	endpoint.pathname =
		server.api === "ollama"
			? "/v1/chat/completions"
			: endpoint.pathname.replace(/\/models$/, "/chat/completions");
	const fetchLocal = options.fetch ?? fetch;
	const deadline = AbortSignal.timeout(
		MACHINE_CHAT_TURN_ANSWER_WINDOW_MS - 60_000,
	);
	const signal = options.signal
		? AbortSignal.any([options.signal, deadline])
		: deadline;
	const unavailable = () => {
		signal.throwIfAborted();
		throw new Error(
			`Start ${name === "lmstudio" ? "LM Studio" : "Ollama"} on this Mac and try again`,
		);
	};
	if (name === "ollama") {
		const tags = new URL("/api/tags", endpoint);
		const listing = await fetchLocal(tags, { signal, redirect: "error" }).catch(
			unavailable,
		);
		if (
			!listing.ok ||
			!localServerModels("ollama", await listing.json()).includes(turn.model)
		)
			throw new Error("This model is not installed locally in Ollama");
	}
	const response = await fetchLocal(endpoint, {
		method: "POST",
		redirect: "error",
		headers: { "Content-Type": "application/json" },
		signal,
		body: JSON.stringify({
			model: turn.model,
			messages: [
				{ role: "system", content: turn.system },
				{ role: "user", content: turn.prompt },
			],
			stream: true,
		}),
	}).catch(unavailable);
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error(
			`The local model server could not answer (HTTP ${response.status})`,
		);
	}

	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	let text = "";
	let buffer = "";
	let finished = false;
	try {
		while (!finished) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += value;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (data === "[DONE]") {
					finished = true;
					break;
				}
				let event: unknown;
				try {
					event = JSON.parse(data);
				} catch {
					throw new Error("The local model server sent an unreadable reply");
				}
				if (!isRecord(event) || event.error)
					throw new Error(
						"The local model server stopped before finishing its reply",
					);
				if (!Array.isArray(event.choices)) continue;
				const choice: unknown = event.choices[0];
				if (!isRecord(choice)) continue;
				if (typeof choice.finish_reason === "string") finished = true;
				const delta = choice.delta;
				if (
					!isRecord(delta) ||
					typeof delta.content !== "string" ||
					!delta.content
				)
					continue;
				text = (text + delta.content).slice(0, MACHINE_TOOL_RESULT_MAX_CHARS);
				options.onText?.(text);
				if (text.length >= MACHINE_TOOL_RESULT_MAX_CHARS) return text;
			}
			if (buffer.length > 1_000_000)
				throw new Error("The local model server sent an oversized event");
		}
		if (!finished || !text.trim())
			throw new Error("The local model server stopped without a reply");
		return text;
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MACHINE_CHAT_TURN_ANSWER_WINDOW_MS } from "@tedix/api-contract/schemas/machine-constants";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ChatTurnFile } from "./machine-chat-files";
import { codexAppServer, textInput } from "./codex-lane-thread";

/** Settings that would send the turn through an API key or another server instead of the ChatGPT plan. */
const NO_API_KEY = {
	OPENAI_API_KEY: undefined,
	CODEX_API_KEY: undefined,
	OPENAI_BASE_URL: undefined,
	TEDIX_CODEX_ATTEMPT_RELAY_URL: undefined,
};

/** Everything that gives Codex a tool or adds the owner's own setup to the chat. */
const FEATURES_OFF = [
	"apps",
	"browser_use",
	"browser_use_external",
	"code_mode_host",
	"computer_use",
	"goals",
	"hooks",
	"image_generation",
	"in_app_browser",
	"model_catalog_lookup",
	"multi_agent",
	"multi_agent_v2",
	"plugins",
	"remote_plugin",
	"shell_tool",
	"skill_mcp_dependency_install",
	"sleep_tool",
	"tool_suggest",
	"unified_exec",
	"view_image",
];

/** What a reply without tools consists of; anything else means Codex had a tool after all. */
const TEXT_ITEMS = new Set([
	"userMessage",
	"agentMessage",
	"reasoning",
	"plan",
	"contextCompaction",
]);

/**
 * Answer one chat turn with Codex signed in to the owner's ChatGPT plan, in
 * one unsaved thread: a read-only sandbox in an empty folder, no tools, no MCP
 * servers, no hooks or plugins, and every request for permission refused. The
 * turn is refused unless Codex reports a ChatGPT sign-in and OpenAI as the
 * provider, so it never spends an API key, and it stops at any tool call.
 */
export async function answerChatTurnWithCodex(
	turn: { system: string; prompt: string; files?: ChatTurnFile[] },
	options: {
		env?: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		command?: string;
		timeoutMs?: number;
	} = {},
): Promise<string> {
	options.signal?.throwIfAborted();
	const folder = mkdtempSync(join(tmpdir(), "tedix-chat-"));
	const server = codexAppServer(
		options.command ?? "codex",
		folder,
		{ ...options.env, ...NO_API_KEY },
		{},
		60_000,
	);
	server.child.stderr.resume();
	let stop: (error: Error) => void = () => {};
	const stopped = new Promise<never>((_, reject) => {
		stop = reject;
	});
	// Raced below; a stop after the answer must not surface as unhandled.
	stopped.catch(() => {});
	server.child.on("error", (error) =>
		stop(
			new Error(
				(error as NodeJS.ErrnoException).code === "ENOENT"
					? "Codex is not installed on this computer"
					: `Codex did not start: ${error.message}`,
			),
		),
	);
	const abort = () => stop(new Error("The chat turn was stopped"));
	options.signal?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(
		() => stop(new Error("Codex took too long to answer")),
		options.timeoutMs ?? MACHINE_CHAT_TURN_ANSWER_WINDOW_MS - 60_000,
	);
	try {
		return await Promise.race([answer(server, turn, folder), stopped]);
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", abort);
		server.close();
		rmSync(folder, { recursive: true, force: true });
	}
}

async function answer(
	server: ReturnType<typeof codexAppServer>,
	turn: { system: string; prompt: string; files?: ChatTurnFile[] },
	cwd: string,
): Promise<string> {
	await server.initialize();
	const signedIn = await server.call("account/read", { refreshToken: false });
	const account = isRecord(signedIn) ? signedIn.account : undefined;
	if (!isRecord(account))
		throw new Error(
			"Codex is not signed in on this computer. Open Codex and sign in with ChatGPT.",
		);
	if (account.type !== "chatgpt")
		throw new Error(
			"Codex on this computer is not signed in with a ChatGPT plan, so it did not answer. Open Codex and sign in with ChatGPT.",
		);
	const read = await server.call("config/read", { cwd });
	if (!isRecord(read) || !isRecord(read.config))
		throw new Error(
			"Codex did not say how it is set up, so it did not answer.",
		);
	const servers = isRecord(read.config.mcp_servers)
		? Object.keys(read.config.mcp_servers)
		: [];
	const started = await server.call("thread/start", {
		cwd,
		ephemeral: true,
		approvalPolicy: "never",
		sandbox: "read-only",
		baseInstructions: turn.system,
		config: {
			developer_instructions: "",
			include_apps_instructions: false,
			include_environment_context: false,
			include_permissions_instructions: false,
			mcp_servers: Object.fromEntries(
				servers.map((name) => [name, { enabled: false }]),
			),
			project_doc_max_bytes: 0,
			skills: { include_instructions: false },
			web_search: "disabled",
			...Object.fromEntries(
				FEATURES_OFF.map((name) => [`features.${name}`, false]),
			),
		},
	});
	const threadId =
		isRecord(started) && isRecord(started.thread) ? started.thread.id : null;
	if (!isRecord(started) || typeof threadId !== "string")
		throw new Error("Codex did not start the reply.");
	if (started.modelProvider !== "openai")
		throw new Error(
			"Codex on this computer is set up to use another provider than your ChatGPT plan, so it did not answer. Remove that provider from its settings.",
		);
	const tools = await server.call("mcpServerStatus/list", { threadId });
	if (
		!isRecord(tools) ||
		tools.nextCursor !== null ||
		!Array.isArray(tools.data) ||
		tools.data.some((row) => !isRecord(row) || row.runtimeStatus !== "disabled")
	)
		throw new Error(TOOLS_REFUSED);

	return new Promise((resolve, reject) => {
		let text = "";
		server.listen(
			(method, params) => {
				if (params.threadId !== threadId) return;
				const item = isRecord(params.item) ? params.item : null;
				if (item && !TEXT_ITEMS.has(String(item.type)))
					return reject(new Error(TOOLS_REFUSED));
				// Codex may think aloud first; the last message is the reply.
				if (
					method === "item/completed" &&
					item?.type === "agentMessage" &&
					typeof item.text === "string" &&
					item.text.trim()
				)
					text = item.text;
				if (method !== "turn/completed" || !isRecord(params.turn)) return;
				if (params.turn.status === "completed" && text) return resolve(text);
				const error = isRecord(params.turn.error) ? params.turn.error : {};
				const reason =
					typeof error.message === "string" ? error.message.slice(0, 300) : "";
				reject(
					new Error(
						`Codex could not answer: ${reason || "no reason was given"}`,
					),
				);
			},
			() => reject(new Error("Codex stopped without an answer")),
		);
		server
			.call("turn/start", {
				threadId,
				input: [
					...textInput(turn.prompt),
					...(turn.files ?? []).map(({ mimeType, data }) => ({
						type: "image",
						url: `data:${mimeType};base64,${data}`,
					})),
				],
			})
			.catch(reject);
	});
}

const TOOLS_REFUSED =
	"Codex on this computer started with tools, so it did not answer. Update Codex and try again.";

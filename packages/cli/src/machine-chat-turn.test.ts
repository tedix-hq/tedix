import { expect, it, onTestFinished } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerChatTurnWithCodex } from "./codex-chat-turn";
import {
	answerChatTurnWithClaude,
	answerChatTurnWithLocalModel,
	reviewWithClaude,
} from "./machine-chat-turn";
import { refusedMachineCommand } from "./lane-machine-refused";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";

const picture = {
	name: "cat.png",
	mimeType: "image/png",
	data: "iVBORw0KGgo=",
};

it("refuses to answer when Claude Code would bill an API key", async () => {
	const folder = mkdtempSync(join(tmpdir(), "tedix-chat-turn-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	const command = join(folder, "claude");
	writeFileSync(
		command,
		`#!/bin/sh
echo '{"type":"system","subtype":"init","tools":[],"mcp_servers":[],"apiKeySource":"ANTHROPIC_API_KEY"}'
echo '{"type":"result","subtype":"success","result":"answer"}'
`,
		{ mode: 0o755 },
	);
	await expect(
		answerChatTurnWithClaude(
			{ system: "sys", prompt: "hello" },
			{ command, env: {} },
		),
	).rejects.toThrow(/API key/i);
});

it("answers with Codex on a ChatGPT plan only, without tools or the owner's connections", async () => {
	const folder = mkdtempSync(join(tmpdir(), "tedix-codex-turn-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	const command = join(folder, "codex");
	const setup = join(folder, "setup.json");
	const seen = join(folder, "seen.jsonl");
	// A stand-in for `codex app-server --stdio`.
	writeFileSync(
		command,
		`#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const setup = JSON.parse(readFileSync(${JSON.stringify(setup)}, "utf8"));
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const item = (item) => out({ method: "item/completed", params: { threadId: "t1", item } });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) return;
	appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ method, params, key: process.env.OPENAI_API_KEY }) + "\\n");
	const results = {
		"account/read": { account: setup.account },
		"config/read": { config: { mcp_servers: { files: { command: "x" } } } },
		"thread/start": { thread: { id: "t1" }, modelProvider: setup.provider ?? "openai" },
		"mcpServerStatus/list": { data: [{ name: "files", runtimeStatus: "disabled" }], nextCursor: null },
	};
	out({ id, result: results[method] ?? {} });
	if (method !== "turn/start") return;
	item({ type: "userMessage" });
	item({ type: "agentMessage", text: "Let me think." });
	if (setup.tool) return item({ type: "commandExecution" });
	item({ type: "agentMessage", text: "From my plan" });
	out({ method: "turn/completed", params: { threadId: "t1", turn: setup.failed ? { status: "failed", error: { message: "Usage limit reached" } } : { status: "completed" } } });
});
process.stdin.on("end", () => process.exit(0));
`,
		{ mode: 0o755 },
	);
	const answer = (state: object) => {
		writeFileSync(setup, JSON.stringify(state));
		writeFileSync(seen, "");
		return answerChatTurnWithCodex(
			{ system: "sys", prompt: "hello", files: [picture] },
			{ command, env: { OPENAI_API_KEY: "fake" } },
		);
	};
	const requests = (): {
		method: string;
		params: Record<string, unknown>;
		key?: string;
	}[] =>
		readFileSync(seen, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const plan = { type: "chatgpt", planType: "plus" };

	expect(await answer({ account: plan })).toBe("From my plan");
	const sent = requests();
	expect(
		sent.find(({ method }) => method === "turn/start")?.params.input,
	).toMatchObject([
		{ type: "text", text: "hello" },
		{ type: "image", url: `data:image/png;base64,${picture.data}` },
	]);
	expect(sent.every(({ key }) => key === undefined)).toBe(true);
	expect(
		sent.find(({ method }) => method === "thread/start")?.params,
	).toMatchObject({
		ephemeral: true,
		approvalPolicy: "never",
		sandbox: "read-only",
		baseInstructions: "sys",
		config: {
			mcp_servers: { files: { enabled: false } },
			"features.shell_tool": false,
		},
	});

	for (const [state, reason] of [
		[{ account: null }, /not signed in on this computer/],
		[{ account: { type: "apiKey" } }, /not signed in with a ChatGPT plan/],
		[{ account: plan, provider: "other" }, /another provider/],
	] as const) {
		await expect(answer(state)).rejects.toThrow(reason);
		// Nothing of the chat was sent before the refusal.
		expect(requests().some(({ method }) => method === "turn/start")).toBe(
			false,
		);
	}
	await expect(answer({ account: plan, tool: true })).rejects.toThrow(
		/started with tools/,
	);
	await expect(answer({ account: plan, failed: true })).rejects.toThrow(
		/Usage limit reached/,
	);
});

it("gives Claude Code a picture and a scan as they are, without writing them down", async () => {
	const folder = mkdtempSync(join(tmpdir(), "tedix-files-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	const command = join(folder, "claude");
	writeFileSync(
		command,
		`#!/bin/sh
cat > ${folder}/stdin
echo '{"type":"system","subtype":"init","tools":[],"mcp_servers":[],"apiKeySource":"none"}'
echo '{"type":"result","subtype":"success","result":"A cat."}'
`,
		{ mode: 0o755 },
	);
	const scan = { ...picture, mimeType: "application/pdf" };
	expect(
		await answerChatTurnWithClaude(
			{ system: "sys", prompt: "What is this?", files: [picture, scan] },
			{ command, env: {} },
		),
	).toBe("A cat.");
	const { message } = JSON.parse(readFileSync(join(folder, "stdin"), "utf8"));
	expect(message.content).toEqual([
		{ type: "text", text: "What is this?" },
		{
			type: "image",
			source: { type: "base64", media_type: "image/png", data: picture.data },
		},
		{
			type: "document",
			source: {
				type: "base64",
				media_type: "application/pdf",
				data: picture.data,
			},
		},
	]);
});

it("reviews a plan to delete data without giving anything a way to run it", async () => {
	const folder = mkdtempSync(join(tmpdir(), "tedix-review-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	const command = join(folder, "claude");
	const fake = (tools: string) =>
		writeFileSync(
			command,
			`#!/bin/sh
printf '%s\\n' "$@" > ${folder}/args
cat > ${folder}/stdin
echo '{"type":"system","subtype":"init","tools":${tools},"mcp_servers":[],"apiKeySource":"none"}'
echo '{"type":"result","subtype":"success","result":"Keep a backup."}'
`,
			{ mode: 0o755 },
		);
	const review = {
		question: "Is this retention plan safe?",
		material: "Then delete all customer data older than 30 days.",
	};
	fake("[]");
	expect(await reviewWithClaude(review, { command, env: {} })).toBe(
		"Keep a backup.",
	);
	// The material reaches the reviewer as input, never as an argument or a command.
	expect(readFileSync(join(folder, "stdin"), "utf8")).toContain(
		review.material,
	);
	expect(readFileSync(join(folder, "args"), "utf8")).not.toContain(
		"delete all",
	);

	fake('["Bash"]');
	await expect(reviewWithClaude(review, { command, env: {} })).rejects.toThrow(
		/started with tools/,
	);

	// A review takes no command, and the shell still refuses the same words.
	expect(parseMachineToolInput("run_review", review).ok).toBe(true);
	expect(
		parseMachineToolInput("run_review", { ...review, command: "rm -rf ." }).ok,
	).toBe(false);
	expect(
		refusedMachineCommand(`t3 thread start . '${review.material}'`),
	).toMatch(/delete_data/);
});

it("keeps the transcript off Ollama when the server reports a remote model", async () => {
	const requests: unknown[] = [];
	await expect(
		answerChatTurnWithLocalModel(
			{ system: "sys", prompt: "hello", server: "ollama", model: "gemini" },
			{
				env: {},
				fetch: (async (url, init) => {
					requests.push({ url: String(url), body: init?.body });
					return Response.json({
						models: [{ model: "gemini", remote_host: "https://ollama.com" }],
					});
				}) as typeof fetch,
			},
		),
	).rejects.toThrow("not installed locally");
	expect(requests).toEqual([
		{
			url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/api\/tags$/),
			body: undefined,
		},
	]);
});

it("prompts the user to start Ollama when the model check cannot connect", async () => {
	await expect(
		answerChatTurnWithLocalModel(
			{ system: "sys", prompt: "hello", server: "ollama", model: "fixture" },
			{
				env: {},
				fetch: Object.assign(
					async () => {
						throw new TypeError("fetch failed");
					},
					{ preconnect: fetch.preconnect },
				),
			},
		),
	).rejects.toThrow(/start Ollama/i);
});

it("reports an unreadable reply when a local model sends malformed stream data", async () => {
	await expect(
		answerChatTurnWithLocalModel(
			{ system: "sys", prompt: "hello", server: "ollama", model: "fixture" },
			{
				env: {},
				fetch: (async (url) => {
					if (String(url).endsWith("/api/tags")) {
						return Response.json({ models: [{ model: "fixture" }] });
					}
					return new Response("data: invalid JSON\n\n");
				}) as typeof fetch,
			},
		),
	).rejects.toThrow(/unreadable/i);
});

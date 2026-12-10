import { afterAll, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	answerChatTurnWithClaude,
	answerChatTurnWithLocalModel,
} from "./machine-chat-turn";

const folder = mkdtempSync(join(tmpdir(), "tedix-chat-turn-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** A stand-in for `claude -p` that reports a sign-in and echoes what it was given. */
function fakeClaude(apiKeySource: string) {
	const path = join(folder, `claude-${apiKeySource}`);
	writeFileSync(
		path,
		`#!/bin/sh
prompt=$(cat)
echo '{"type":"system","subtype":"init","apiKeySource":"${apiKeySource}"}'
printf '{"type":"result","subtype":"success","is_error":false,"result":"%s|%s"}\\n' "$prompt" "\${ANTHROPIC_API_KEY:-none}"
`,
	);
	chmodSync(path, 0o755);
	return path;
}

it("answers on the subscription sign-in and never passes an API key along", async () => {
	const text = await answerChatTurnWithClaude(
		{ system: "sys", prompt: "hello" },
		{
			command: fakeClaude("none"),
			env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-test" },
		},
	);
	expect(text).toBe("hello|none");
});

it("refuses to answer when Claude Code would bill an API key", async () => {
	await expect(
		answerChatTurnWithClaude(
			{ system: "sys", prompt: "hello" },
			{
				command: fakeClaude("ANTHROPIC_API_KEY"),
				env: { PATH: process.env.PATH },
			},
		),
	).rejects.toThrow("not a Claude subscription sign-in");
});

it("streams LM Studio text across chunk boundaries without forwarding reasoning", async () => {
	const snapshots: string[] = [];
	const encode = new TextEncoder();
	const text = await answerChatTurnWithLocalModel(
		{
			system: "sys",
			prompt: "hello",
			server: "lmstudio",
			model: "qwen/qwen3-4b-2507",
		},
		{
			env: {},
			onText: (reply) => snapshots.push(reply),
			fetch: (async (url, init) => {
				expect(String(url)).toBe("http://127.0.0.1:1234/v1/chat/completions");
				expect(init?.redirect).toBe("error");
				expect(JSON.parse(String(init?.body))).toMatchObject({
					model: "qwen/qwen3-4b-2507",
					stream: true,
				});
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								encode.encode(
									'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"Hel',
								),
							);
							controller.enqueue(
								encode.encode(
									'lo"}}]}\n\ndata: {"choices":[{"delta":{"content":"!"}}]}\n\ndata: [DONE]\n\n',
								),
							);
							controller.close();
						},
					}),
				);
			}) as typeof fetch,
		},
	);
	expect(snapshots).toEqual(["Hello", "Hello!"]);
	expect(text).toBe("Hello!");
});

it("keeps the transcript off Ollama when the server reports a remote model", async () => {
	const requests: string[] = [];
	await expect(
		answerChatTurnWithLocalModel(
			{ system: "sys", prompt: "hello", server: "ollama", model: "gemini" },
			{
				env: {},
				fetch: (async (url) => {
					requests.push(String(url));
					return Response.json({
						models: [{ model: "gemini", remote_host: "https://ollama.com" }],
					});
				}) as typeof fetch,
			},
		),
	).rejects.toThrow("not installed locally");
	expect(requests).toEqual(["http://127.0.0.1:11434/api/tags"]);
});

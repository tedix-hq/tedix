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
	).rejects.toThrow(/^Start Ollama on this Mac and try again$/);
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
	).rejects.toThrow(/^The local model server sent an unreadable reply$/);
});

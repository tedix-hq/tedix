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

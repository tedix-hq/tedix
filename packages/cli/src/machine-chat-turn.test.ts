import { afterAll, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerChatTurnWithClaude } from "./machine-chat-turn";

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

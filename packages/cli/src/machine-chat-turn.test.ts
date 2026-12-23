import { expect, it, onTestFinished } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	answerChatTurnWithClaude,
	answerChatTurnWithLocalModel,
} from "./machine-chat-turn";

it("refuses to answer when Claude Code would bill an API key", async () => {
	const folder = mkdtempSync(join(tmpdir(), "tedix-chat-turn-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
	const command = join(folder, "claude");
	writeFileSync(
		command,
		`#!/bin/sh
echo '{"type":"system","subtype":"init","apiKeySource":"ANTHROPIC_API_KEY"}'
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

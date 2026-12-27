import { expect, it, onTestFinished } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	answerChatTurnWithClaude,
	answerChatTurnWithLocalModel,
	reviewWithClaude,
} from "./machine-chat-turn";
import { refusedMachineCommand } from "./lane-machine-refused";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";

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

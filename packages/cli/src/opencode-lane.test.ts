import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fictionalAcpAgent,
	stopFictionalAcpAgents,
} from "./acp-agent.test-support";
import { AgentRuntime } from "./agent-runtime";
import { openCodeLaneEnv } from "./opencode-lane-env";
import { openCodeAdapter, openCodeExportUsage } from "./opencode-agent-adapter";
const dirs: string[] = [];
const originalGatewayToken = process.env.CF_AI_GATEWAY_TOKEN;
beforeAll(() => {
	process.env.CF_AI_GATEWAY_TOKEN = "fictional-gateway-token";
});
afterAll(() => {
	if (originalGatewayToken === undefined)
		delete process.env.CF_AI_GATEWAY_TOKEN;
	else process.env.CF_AI_GATEWAY_TOKEN = originalGatewayToken;
	stopFictionalAcpAgents();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const id = "ses_0123456789abABCDEFGHIJKLMN";

it("reads OpenCode 2 usage for every assistant step in the marked turn", () => {
	const marker = "current-turn";
	const tag = `<!-- tedix-turn:${Buffer.from(marker).toString("base64url")} -->`;
	const toolStep = {
		type: "assistant",
		model: { providerID: "azure", id: "gpt-6.2-sol" },
		content: [{ type: "tool" }],
		tokens: {
			input: 3,
			output: 20,
			reasoning: 4,
			cache: { read: 9, write: 7 },
		},
	};
	const exported = {
		info: { id },
		messages: [
			{ type: "user", text: "Previous prompt" },
			toolStep,
			{ type: "user", text: `New prompt\n${tag}` },
			toolStep,
			{ type: "synthetic", text: "Continue" },
			{ type: "system", text: "Instructions updated" },
			{
				type: "assistant",
				model: { providerID: "anthropic", id: "claude-opus-5-5" },
				content: [{ type: "text", text: "Done" }],
				tokens: { input: 8, output: 12 },
			},
			{ type: "idle", outcome: "succeeded" },
		],
	};
	expect(openCodeExportUsage(exported, id, marker)).toEqual([
		{
			model: "gpt-6.2-sol",
			input: 19,
			output: 24,
			cached: 9,
			cacheWrite: 7,
			reasoning: 4,
		},
		{
			model: "claude-opus-5-5",
			input: 8,
			output: 12,
			cached: 0,
			cacheWrite: 0,
			reasoning: 0,
		},
	]);
	expect(openCodeExportUsage(exported, id, "previous-turn")).toBeUndefined();
});

it("keeps valid assistant steps when an aborted or streaming step lacks tokens", () => {
	const marker = "partial-step-turn";
	const tag = `<!-- tedix-turn:${Buffer.from(marker).toString("base64url")} -->`;
	const exported = {
		info: { id },
		messages: [
			{ type: "user", text: `Prompt\n${tag}` },
			{
				type: "assistant",
				model: { providerID: "azure", id: "gpt-6.2-sol" },
				content: [{ type: "tool" }],
				tokens: {
					input: 5,
					output: 15,
					reasoning: 0,
					cache: { read: 100, write: 10 },
				},
			},
			{
				type: "assistant",
				model: { providerID: "azure", id: "gpt-6.2-sol" },
				content: [],
			},
		],
	};
	expect(openCodeExportUsage(exported, id, marker)).toEqual([
		{
			model: "gpt-6.2-sol",
			input: 115,
			output: 15,
			cached: 100,
			cacheWrite: 10,
			reasoning: 0,
		},
	]);
});

it("still reads OpenCode 1 step usage from a marked export", () => {
	const marker = "legacy-turn";
	const tag = `<!-- tedix-turn:${Buffer.from(marker).toString("base64url")} -->`;
	const exported = {
		info: { id },
		messages: [
			{ info: { role: "user" }, parts: [{ type: "text", text: tag }] },
			{
				info: { role: "assistant", modelID: "legacy-model" },
				parts: [
					{ type: "step-start" },
					{ type: "step-finish", tokens: { input: 10, output: 3 } },
				],
			},
		],
	};
	expect(openCodeExportUsage(exported, id, marker)).toEqual([
		{
			model: "legacy-model",
			input: 10,
			output: 3,
			cached: 0,
			cacheWrite: 0,
			reasoning: 0,
		},
	]);
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "opencode-lane-test-"));
	dirs.push(dir);
	return dir;
}
/** A fictional `opencode acp` holding the admitted session; `turn` answers each prompt. */
function openCodeAgent(dir: string, turn: string) {
	const agent = fictionalAcpAgent(dir, {
		name: "opencode",
		sessionIds: [id],
		turn,
	});
	agent.seed(id);
	const script = readFileSync(agent.executable, "utf8");
	const firstLineEnd = script.indexOf("\n") + 1;
	writeFileSync(
		agent.executable,
		script.slice(0, firstLineEnd) +
			`if (process.argv[2] !== 'acp') {
  const path = ${JSON.stringify(join(dir, "export"))};
  const fs = require('node:fs');
  if (process.argv[2] !== 'export' || !fs.existsSync(path)) process.exit(1);
  process.stdout.write(fs.readFileSync(path));
  process.exit(0);
}
` +
			script.slice(firstLineEnd),
	);
	return agent;
}
it("loads a gateway token only into the child and preserves an environment override", () => {
	const parent = { TEDIX_AGENT_SESSION: "codex:parent", PATH: "/bin" };
	const child = openCodeLaneEnv(parent, () => "fictional-keychain-token");
	expect(child.CF_AI_GATEWAY_TOKEN).toBe("fictional-keychain-token");
	expect(child.TEDIX_AGENT_SESSION).toBeUndefined();
	expect(parent).toEqual({ TEDIX_AGENT_SESSION: "codex:parent", PATH: "/bin" });
	expect(
		openCodeLaneEnv({ CF_AI_GATEWAY_TOKEN: "environment-token" }, () => {
			throw new Error("Keychain must not be read for an environment override");
		}).CF_AI_GATEWAY_TOKEN,
	).toBe("environment-token");
	expect(
		openCodeLaneEnv({}, () => undefined).CF_AI_GATEWAY_TOKEN,
	).toBeUndefined();
});

it("never sends a pending brief again after a restart and fails the unobserved turn", async () => {
	const dir = fixture();
	const agent = openCodeAgent(dir, "");
	const open = {
		cwd: dir,
		model: "fictional/model",
		settings: {},
		resume: {
			version: 1 as const,
			sessionId: id,
			cwd: dir,
			model: "fictional/model",
			settings: {},
		},
	};
	const before = openCodeAdapter({ executable: agent.executable });
	const first = await new AgentRuntime(before).openSession(open);
	await first.startTurn({ text: "brief", marker: "delivered" });
	await first.close();
	// The runner's process ends, and with it the ACP process that ran the turn.
	await before.shutdown();

	const after = openCodeAdapter({ executable: agent.executable });
	try {
		const resumed = await new AgentRuntime(after).openSession({
			...open,
			resume: { ...open.resume, pending: { marker: "delivered" } },
		});
		expect(await resumed.recover("delivered")).toBe("delivered");
		for await (const event of resumed.events)
			if (event.type === "turn_terminal") {
				expect(event).toMatchObject({
					status: "failed",
					failure: { retryable: false },
				});
				break;
			}
		await resumed.close();
		const other = await new AgentRuntime(after).openSession({
			...open,
			resume: { ...open.resume, pending: { marker: "never-sent" } },
		});
		expect(await other.recover("never-sent")).toBe("unknown");
		await other.close();
	} finally {
		await after.shutdown();
	}
	expect(agent.count("sends")).toBe(1);
});

it("keeps every process of a runner run on the run's own OpenCode database", async () => {
	const dir = fixture();
	const agent = openCodeAgent(dir, "reply({ stopReason: 'end_turn' });");
	const log = join(dir, "launches");
	const script = readFileSync(agent.executable, "utf8");
	const firstLineEnd = script.indexOf("\n") + 1;
	writeFileSync(
		agent.executable,
		script.slice(0, firstLineEnd) +
			`require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.argv.slice(2), process.env.OPENCODE_DB ?? null]) + '\\n');\n` +
			script.slice(firstLineEnd),
	);
	const database = join(dir, "run", "opencode", "opencode.db");
	const adapter = openCodeAdapter({
		executable: agent.executable,
		env: { OPENCODE_DB: database },
		// The lane's turn environment copies the runner's, which may name the shared database.
		turnEnv: () => ({ OPENCODE_DB: join(dir, "shared", "opencode.db") }),
	});
	try {
		const session = await new AgentRuntime(adapter).openSession({
			cwd: dir,
			model: "fictional/model",
			settings: {},
		});
		await session.startTurn({ text: "brief", marker: "turn-1" });
		for await (const event of session.events)
			if (event.type === "turn_terminal") break;
		await session.close();
	} finally {
		await adapter.shutdown();
	}
	const launches = readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as [string[], string | null]);
	expect(launches.filter(([args]) => args[0] === "acp")).toHaveLength(2);
	// The background service reads the shared database, so export runs standalone.
	expect(launches).toContainEqual([
		["session", "export", id, "--standalone"],
		database,
	]);
	for (const [, launched] of launches) expect(launched).toBe(database);
});

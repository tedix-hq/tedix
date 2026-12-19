import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fictionalAcpAgent,
	stopFictionalAcpAgents,
} from "./acp-agent.test-support";
import { AgentRuntime } from "./agent-runtime";
import type { AgentSessionSnapshot } from "./agent-adapter";
import { prepareLaneAgent } from "./lane-agent";
import { openCodeLaneEnv } from "./opencode-lane-env";
import {
	openCodeAdapter,
	openCodeExportUsage,
	openCodeRetainedUsage,
} from "./opencode-agent-adapter";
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

it("reads complete OpenCode 2 assistant steps from the marked turn", () => {
	const marker = "current-turn";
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
			{
				type: "user",
				text: "New prompt\n<!-- tedix-turn:Y3VycmVudC10dXJu -->",
			},
			toolStep,
			{ type: "synthetic", text: "Continue" },
			{ type: "system", text: "Instructions updated" },
			{
				type: "assistant",
				model: { providerID: "anthropic", id: "claude-opus-5-5" },
				content: [{ type: "text", text: "Done" }],
				tokens: { input: 8, output: 12 },
			},
			{ type: "assistant", model: toolStep.model, content: [] },
			{ type: "idle", outcome: "succeeded" },
		],
	};
	const expected = [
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
	];
	expect(openCodeExportUsage(exported, id, marker)).toEqual(expected);
	expect(openCodeExportUsage(exported, id, "previous-turn")).toBeUndefined();
	// The same native session later continued under a different Attempt.
	const later = {
		...exported,
		messages: [
			...exported.messages,
			{ type: "user", text: "Later Attempt" },
			toolStep,
		],
	};
	expect(openCodeRetainedUsage(later, id, [marker])).toEqual(expected);
});

function openCodeFixture(turn: string) {
	const dir = mkdtempSync(join(tmpdir(), "opencode-lane-test-"));
	dirs.push(dir);
	const agent = fictionalAcpAgent(dir, {
		name: "opencode",
		sessionIds: [id],
		turn,
	});
	agent.seed(id);
	const executable = join(dir, "opencode-cli");
	writeFileSync(
		executable,
		`#!/bin/sh
dir=\${0%/*}
printf '%s\\t%s\\n' "$*" "$OPENCODE_DB" >> "$dir/launches"
[ "$1" = acp ] || exit 1
exec "$dir/opencode" "$@"
`,
		{ mode: 0o700 },
	);
	return { dir, agent, executable };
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
});

it("loads an interrupted OpenCode turn and checkpoints one continuation in the same session", async () => {
	const { dir, agent, executable } = openCodeFixture(
		`if (text.startsWith("brief\\n")) {
			fail({ code: -32602, message: 'Expected continuation context' });
		} else {
			update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered answer' } });
			reply({ stopReason: 'end_turn' });
		}`,
	);
	// The previous process delivered the brief and stopped before it could reply.
	writeFileSync(
		join(dir, "sessions", `${id}.json`),
		JSON.stringify({ prompts: ["brief\n<!-- tedix-turn:aW50ZXJydXB0ZWQ -->"] }),
	);
	const openLane = () =>
		prepareLaneAgent("opencode", dir, executable, "fictional/model", id);
	let saved: AgentSessionSnapshot["pending"];
	const run = {
		text: "brief",
		canContinue: () => true,
		onStarted() {},
		hooks: {
			env: {},
			onSpawn() {},
			onLine() {},
			onNotification() {},
			onStderr() {},
		},
	};

	const resumed = (await openLane()).agent;
	try {
		const result = await resumed.turn({
			...run,
			pending: { marker: "interrupted", turnId: "previous-turn" },
			checkpoint(snapshot) {
				if (!snapshot.pending?.turnId) {
					expect(snapshot.pending?.replayed).toBe(true);
					expect(agent.count("sends")).toBe(0);
				}
				saved = snapshot.pending;
			},
		});
		expect(result.event.status).toBe("completed");
		expect(result.message).toBe("Recovered answer");
	} finally {
		await resumed.close();
	}

	const restarted = (await openLane()).agent;
	try {
		await expect(
			restarted.turn({ ...run, pending: saved, checkpoint() {} }),
		).rejects.toThrow("the brief was not sent again");
	} finally {
		await restarted.close();
	}
	expect(agent.count("setups")).toBe(0);
	expect(
		agent
			.calls()
			.filter((call) => call.method === "session/prompt")
			.map((call) => call.params.sessionId),
	).toEqual([id]);
});

it("keeps every process of a runner run on the run's own OpenCode database", async () => {
	const { dir, executable } = openCodeFixture(
		"reply({ stopReason: 'end_turn' });",
	);
	const database = join(dir, "run", "opencode", "opencode.db");
	const adapter = openCodeAdapter({
		executable,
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
	const launches = readFileSync(join(dir, "launches"), "utf8")
		.trim()
		.split("\n")
		.map((line) => line.split("\t"));
	expect(launches.filter(([args]) => args === "acp")).toHaveLength(2);
	// The background service reads the shared database, so export runs standalone.
	expect(launches).toContainEqual([
		`session export ${id} --standalone`,
		database,
	]);
	for (const [, launched] of launches) expect(launched).toBe(database);
});

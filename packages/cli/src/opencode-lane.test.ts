import { afterAll, beforeAll, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	acpConformanceFixture,
	fictionalAcpAgent,
	stopFictionalAcpAgents,
} from "./acp-agent.test-support";
import { adapterConformance } from "./agent-conformance.test-support";
import { AgentRuntime } from "./agent-runtime";
import { openCodePreflight } from "./lane-executor-preflight";
import { openCodeLaneEnv } from "./opencode-lane-env";
import { runLaneProcess } from "./lane-run";
import {
	openCodeAdapter,
	openCodeExportStallState,
} from "./opencode-agent-adapter";
import {
	PROVIDER_AUTH_FAILURE_NOTE,
	PROVIDER_ROUTE_FAILURE_NOTE,
} from "./lane-routing";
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
async function runOpenCodeLane(
	dir: string,
	executable: string,
	deps: Parameters<typeof runLaneProcess>[1] = {},
) {
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Inspect a fictional widget");
	const reports: Record<string, unknown>[] = [];
	const code = await runLaneProcess(
		[
			"run",
			"--executor",
			"opencode",
			"--model",
			"fictional/model",
			"--project",
			"11111111-1111-4111-8111-111111111111",
			"--brief",
			brief,
			"--",
			executable,
		],
		{
			cwd: dir,
			sessionKey: id,
			report: async (input) => {
				reports.push(input);
				return {};
			},
			...deps,
		},
	);
	return {
		code,
		telemetry: reports.at(-1)?.telemetry as Record<string, unknown>,
	};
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
it("fails pre-flight only when the config names a gateway token that nothing supplies", () => {
	const dir = fixture();
	const env = { XDG_CONFIG_HOME: dir };
	const missing = () => ({});
	expect(openCodePreflight(env, missing)).toBeUndefined();
	mkdirSync(join(dir, "opencode"));
	writeFileSync(
		join(dir, "opencode", "opencode.jsonc"),
		'{"provider":{"azure":{"options":{"headers":{"cf-aig-authorization":"Bearer {env:CF_AI_GATEWAY_TOKEN}"}}}}}',
	);
	expect(openCodePreflight(env, missing)).toContain("CF_AI_GATEWAY_TOKEN");
	expect(
		openCodePreflight(env, missing, "google-vertex/gemini"),
	).toBeUndefined();
	expect(openCodePreflight(env, missing, "azure/model")).toContain(
		"CF_AI_GATEWAY_TOKEN",
	);
	expect(
		openCodePreflight(env, () => ({ CF_AI_GATEWAY_TOKEN: "fictional-token" })),
	).toBeUndefined();
});

it("prices OpenCode request usage from the current ACP turn export", async () => {
	const dir = fixture();
	const agent = openCodeAgent(
		dir,
		`
writeFileSync(file('export'), JSON.stringify({
 info: { id: ${JSON.stringify(id)} },
 messages: [
   { info: { role: 'assistant', modelID: 'model' }, parts: [
     { type: 'step-finish', tokens: { input: 9999, output: 9999 } }
   ] },
   { info: { role: 'user' }, parts: [{ type: 'text', text }] },
   { info: { role: 'assistant', modelID: 'model' }, parts: [
     { type: 'step-finish', tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 90, write: 4 } } },
     { type: 'step-finish', tokens: { input: 8, output: 3, cache: { read: 20 } } }
   ] }
 ]
}));
reply({ stopReason: 'end_turn', usage: { inputTokens: 18, outputTokens: 8 } });`,
	);
	const { code, telemetry } = await runOpenCodeLane(dir, agent.executable);
	expect(code).toBe(0);
	expect(telemetry).toMatchObject({
		usage: { input: 132, output: 10, cached: 110, reasoning: 2 },
		usageSamples: [
			{
				model: "model",
				input: 104,
				output: 7,
				cached: 90,
				reasoning: 2,
				cacheWrite: 4,
			},
			{
				model: "model",
				input: 28,
				output: 3,
				cached: 20,
				reasoning: 0,
				cacheWrite: 0,
			},
		],
	});
});

it("runs a lane turn on `opencode acp` and reports its answer, tools and usage", async () => {
	const dir = fixture();
	const agent = openCodeAgent(
		dir,
		`if (process.env.CF_AI_GATEWAY_TOKEN !== 'fictional-gateway-token') return fail({ code: -32000, message: 'missing gateway token' });
const answer = await request('session/request_permission', { options: [{ optionId: 'once', kind: 'allow_once' }] });
record('permission-answer', answer);
for (const status of ['pending', 'completed'])
 update({ sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update', toolCallId: 'one', title: 'shell', kind: 'execute', status, rawInput: { command: 'ls' } });
update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final ' } });
update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'result' } });
reply({ stopReason: 'end_turn', usage: { inputTokens: 150, outputTokens: 30, cachedInputTokens: 40 } });`,
	);
	const { code, telemetry } = await runOpenCodeLane(dir, agent.executable);
	expect(code).toBe(0);
	expect(telemetry).toMatchObject({
		outcome: "succeeded",
		provider: "fictional",
		reasoningEffort: null,
		finalMessage: "final result",
		tools: { shell: 1 },
		usage: { input: 150, output: 30, cached: 40, reasoning: 0 },
	});
	const calls = agent.calls();
	// Setup checks the admitted session in its own process; the turn loads it again and prompts once.
	expect(calls.filter((call) => call.method === "session/new")).toEqual([]);
	expect(
		calls.filter((call) => call.method === "session/load").length,
	).toBeGreaterThan(0);
	expect(
		calls.find((call) => call.method === "session/set_model")?.params,
	).toEqual({ sessionId: id, modelId: "fictional/model" });
	expect(agent.count("sends")).toBe(1);
	// The default auto permission mode answers with OpenCode's allow-once option.
	expect(
		calls.find((call) => call.method === "permission-answer")?.params,
	).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
});

it("stops provider silence before any tool for safe fresh recovery", async () => {
	const dir = fixture();
	const agent = openCodeAgent(dir, "");
	const inspected: string[] = [];
	const activities: string[] = [];
	const { code, telemetry } = await runOpenCodeLane(dir, agent.executable, {
		providerStallMs: 200,
		confirmProviderStallSafe: async ({ sessionKey, marker }) => {
			inspected.push(sessionKey);
			return marker.length > 0;
		},
		onNativeActivity: ({ state }) => activities.push(state),
	});
	expect(code).toBe(1);
	expect(inspected[0]).toBe(id);
	expect(activities).toEqual(["provider_stall_warning", "provider_stalled"]);
	expect(telemetry.finalMessage).toContain("safe fresh recovery");
	expect(
		agent.calls().filter((call) => call.method === "session/cancel"),
	).toHaveLength(1);
});

it("stops a silent turn after an approval and a finished tool without fresh recovery", async () => {
	const dir = fixture();
	const agent = openCodeAgent(
		dir,
		`await request('session/request_permission', { options: [{ optionId: 'once', kind: 'allow_once' }] });
update({ sessionUpdate: 'tool_call', toolCallId: 'one', title: 'shell', status: 'completed' });`,
	);
	const activities: string[] = [];
	const { code } = await runOpenCodeLane(dir, agent.executable, {
		providerStallMs: 200,
		confirmProviderStallSafe: async () => true,
		onNativeActivity: ({ state }) => activities.push(state),
	});
	expect(code).toBe(1);
	expect(
		activities.filter((state) => state.startsWith("provider_stall")),
	).toEqual(["provider_stall_warning", "provider_stall_stopped"]);
});

it("proves a stall safe only from the persisted turn that carries the marker", () => {
	const tag = `<!-- tedix-turn:${Buffer.from("marker").toString("base64url")} -->`;
	// The `opencode export` shape from OpenCode 1.19.
	const finished = { time: { created: 1, completed: 2 }, finish: "stop" };
	const state = (
		parts: unknown[],
		prompt = `brief\n${tag}`,
		answer: Record<string, unknown> = finished,
		close: unknown[] = [{ type: "step-finish" }],
	) =>
		openCodeExportStallState(
			{
				info: { id },
				messages: [
					{
						info: { role: "user" },
						parts: [{ type: "text", text: prompt }],
					},
					{
						info: { role: "assistant", ...answer },
						parts: [{ type: "step-start" }, ...parts, ...close],
					},
				],
			},
			id,
			"marker",
		);
	expect(state([{ type: "reasoning" }, { type: "text" }])).toBe("clean");
	expect(state([{ type: "tool", state: { status: "completed" } }])).toBe(
		"settled",
	);
	expect(state([{ type: "tool", state: { status: "running" } }])).toBe(
		"unknown",
	);
	expect(state([{ type: "subtask" }])).toBe("unknown");
	expect(state([{ type: "reasoning" }], "an earlier brief")).toBe("unknown");
	// A held model stream: step-start and text, no step-finish or completion.
	expect(
		state([{ type: "text" }], undefined, { time: { created: 1 } }, []),
	).toBe("unknown");
	expect(state([{ type: "text" }], undefined, finished, [])).toBe("unknown");
	expect(
		state([{ type: "tool", state: { status: "completed" } }], undefined, {
			...finished,
			finish: "tool-calls",
		}),
	).toBe("unknown");
	// The OpenCode 2 `session export` shape.
	expect(
		openCodeExportStallState(
			{
				info: { id },
				messages: [
					{ type: "user", content: [{ type: "text", text: `brief\n${tag}` }] },
					{ type: "assistant", content: [{ type: "text" }] },
				],
			},
			id,
			"marker",
		),
	).toBe("clean");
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

it.each([
	[
		"ProviderAuthError",
		"401 Unauthorized from the AI Gateway",
		PROVIDER_AUTH_FAILURE_NOTE,
	],
	[
		"provider.no-route",
		"Variant unavailable for fictional/model: medium",
		PROVIDER_ROUTE_FAILURE_NOTE,
	],
])(
	"marks %s so the dispatcher pauses instead of failing the task",
	async (name, message, note) => {
		const dir = fixture();
		const agent = openCodeAgent(
			dir,
			`fail(${JSON.stringify({ code: -32000, message, data: { errorName: name } })});`,
		);
		const { code, telemetry } = await runOpenCodeLane(dir, agent.executable);
		expect(code).toBe(1);
		expect(telemetry.outcome).toBe("failed");
		expect(telemetry.finalMessage).toContain(note);
		expect(telemetry.finalMessage).toContain(name);
	},
);

adapterConformance("opencode", () => {
	const dir = fixture();
	const agent = fictionalAcpAgent(dir, {
		name: "opencode",
		sessionIds: Array.from(
			{ length: 9 },
			(_, index) => `ses_0123456789ab${"ABCDEFGHIJKLM"}${index}`,
		),
	});
	return acpConformanceFixture(
		dir,
		agent,
		openCodeAdapter({ executable: agent.executable, setupTimeoutMs: 1000 }),
		"fictional/model",
	);
});

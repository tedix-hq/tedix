import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { compactTimelineReceipt } from "../src/artifact-timeline";
import { DISPATCH_SHIM } from "../src/runner";
import { WORKFLOW_FETCH_GATE_MODULE } from "../src/runner-fetch-gate";

class PermanentError extends Error {}
const context = new AsyncLocalStorage<Record<string, unknown>>();
const imports = DISPATCH_SHIM.match(
	/import \{([\s\S]*?)\} from "\.\/workflow-fetch-gate\.js";/,
)![1]!
	.replace(/^[\s\S]*import \{/, "")
	.split(",")
	.map((name) => name.trim())
	.filter(Boolean);
const strip = (source: string) =>
	source
		.replace(/import [\s\S]*? from [^;]+;/g, "")
		.replace(/export default TenantSkillWorkflow;/g, "")
		.replace(/export \{[^}]+\};/g, "")
		.replace(/export /g, "");
const helpers = new Function(
	"NonRetryableError",
	"workflowCallContext",
	`${strip(WORKFLOW_FETCH_GATE_MODULE)}; return {${imports.join(",")}, createWorkflowOperation, createWorkflowFetchGate};`,
)(PermanentError, context);
const runtime = new Function(
	"WorkflowEntrypoint",
	"NonRetryableError",
	"workflowCallContext",
	"userMod",
	...imports,
	`${strip(DISPATCH_SHIM)}; return {wrapStep, buildMcpProxy, makeTimeline};`,
)(
	class {},
	PermanentError,
	context,
	{},
	...imports.map((name) => helpers[name]),
);

function harness({ failNetworkStore = false } = {}) {
	const rows = new Map<
		string,
		NonNullable<ReturnType<typeof compactTimelineReceipt>>
	>();
	const artifacts = new Map<string, unknown>();
	const nativeConfigs: unknown[] = [];
	const state = { attempt: 1, fetches: 0, engineReturns: 0 };
	const env = {
		__ARTIFACT_BRIDGE__: {
			record: async (input: Parameters<typeof compactTimelineReceipt>[0]) => {
				if (failNetworkStore && input.path.includes("/network/"))
					throw new Error("store unavailable");
				const compact = compactTimelineReceipt(input);
				if (compact) rows.set(input.path, compact);
				artifacts.set(input.path, structuredClone(input.value));
			},
		},
		__MCP_BRIDGE__: {
			call: async ({ method }: { method: string }) => {
				if (method === "fail") throw new Error("provider unavailable");
				if (method === "forbid")
					throw Object.assign(
						new Error("MCP tool error: FORBIDDEN: not shared with you"),
						{ name: "McpToolError" },
					);
				return { value: "sensitive body" };
			},
		},
	};
	const run = { runId: "run", executionEpoch: 2 };
	const mcp = runtime.buildMcpProxy(env, run);
	const native = {
		do: async (
			name: string,
			configOrFn: unknown,
			maybeFn?: (ctx: unknown) => unknown,
		) => {
			const config = typeof configOrFn === "function" ? {} : (configOrFn ?? {});
			const fn =
				typeof configOrFn === "function"
					? (configOrFn as (ctx: unknown) => unknown)
					: maybeFn!;
			nativeConfigs.push(config);
			const result = await fn({
				step: { name, count: 1 },
				attempt: state.attempt,
				config,
			});
			state.engineReturns++;
			return result;
		},
		sleep: async () => {},
		sleepUntil: async () => {},
		waitForEvent: async () => ({ payload: "secret event" }),
	};
	const step = runtime.wrapStep(native, env, runtime.makeTimeline(), run);
	const fetch = helpers.createWorkflowFetchGate(
		() => context.getStore(),
		async (request: Request) => {
			state.fetches++;
			const host = new URL(request.url).host;
			expect(
				[...rows.values()].some(
					(row) => row.host === host && row.outcome === "pending",
				),
			).toBe(true);
			if (host === "disconnect.test") throw new Error("socket reset");
			return new Response("body", {
				status: host === "limited.test" ? 429 : 200,
			});
		},
		() => new Error("outside step"),
		helpers.createWorkflowOperation,
		helpers.trackWorkflowOperation,
		Promise.reject.bind(Promise),
		(args: [string]) => [new Request(args[0])],
	);
	return { rows, artifacts, nativeConfigs, step, mcp, fetch, state };
}

describe("compact workflow recording", () => {
	test("records concurrent MCP and fetch calls, including HTTP and transport failures", async () => {
		const h = harness();
		await h.step.do("collect", async () => {
			await Promise.all([
				h.mcp.tools.read({}),
				h.fetch("https://ok.test/?token=secret"),
				h.fetch("https://limited.test/"),
			]);
			await expect(
				Promise.resolve(h.fetch("https://disconnect.test/")),
			).rejects.toThrow("socket reset");
			await expect(Promise.resolve(h.mcp.tools.fail({}))).rejects.toThrow(
				"provider unavailable",
			);
		});
		const records = [...h.rows.values()];
		expect(records).toHaveLength(6);
		expect(
			records.map(({ kind, host, method, outcome, httpStatus }) => [
				kind,
				host ?? method,
				outcome,
				httpStatus,
			]),
		).toEqual(
			expect.arrayContaining([
				["step", undefined, "success", undefined],
				["mcp", "read", "success", undefined],
				["mcp", "fail", "failure", undefined],
				["network", "ok.test", "success", 200],
				["network", "limited.test", "failure", 429],
				["network", "disconnect.test", "failure", null],
			]),
		);
		expect(JSON.stringify(records)).not.toMatch(/token=secret|sensitive body/);
	});

	test("stops fetch when recording fails", async () => {
		const h = harness({ failNetworkStore: true });
		await expect(
			h.step.do("read", () => h.fetch("https://example.test/ok")),
		).rejects.toThrow("store unavailable");
		expect(h.state.fetches).toBe(0);
	});

	test("records sleep, sleepUntil and wait timing without event payloads", async () => {
		const h = harness();
		await h.step.sleep("pause", "1 second");
		await h.step.sleepUntil("wake", Date.now());
		await h.step.waitForEvent("approval", { type: "approved" });
		const records = [...h.rows.values()];
		expect(records).toMatchObject([
			{ name: "pause", kind: "sleep", outcome: "success" },
			{ name: "wake", kind: "sleep", outcome: "success" },
			{ name: "approval", kind: "wait", outcome: "success" },
		]);
		expect(
			records.every(
				(row) => row.startedAt && row.endedAt && row.durationMs !== null,
			),
		).toBe(true);
		expect(JSON.stringify(records)).not.toContain("secret event");
	});

	test("keeps failed and succeeded retry receipts", async () => {
		const h = harness();
		await expect(h.step.do("read", () => h.mcp.tools.fail({}))).rejects.toThrow(
			"provider unavailable",
		);
		h.state.attempt++;
		await h.step.do("read", () => h.mcp.tools.read({}));
		expect(
			[...h.rows.values()].filter((row) => row.kind === "step"),
		).toMatchObject([
			{ attempt: 1, outcome: "failure" },
			{ attempt: 2, outcome: "success" },
		]);
		const attemptIdentity = { executionEpoch: 2, stepCount: 1 };
		expect(h.artifacts.get("outputs/x:read.error.json")).toMatchObject({
			...attemptIdentity,
			attempt: 1,
		});
		expect(h.artifacts.get("outputs/x:read.json")).toMatchObject({
			...attemptIdentity,
			attempt: 2,
		});
	});

	test("fails a refused call once instead of letting the engine retry it", async () => {
		const h = harness();
		await expect(
			h.step.do("read", () => h.mcp.tools.forbid({})),
		).rejects.toBeInstanceOf(PermanentError);
		// The engine sees a returned value, so it schedules no retry.
		expect(h.state.engineReturns).toBe(1);
		expect(h.artifacts.get("outputs/x:read.error.json")).toMatchObject({
			retryable: false,
		});
	});

	test("stores author lineage only for public output and keeps it out of engine config", async () => {
		const h = harness();
		const tedix = {
			purpose: "Summarize the brief",
			inputs: [
				{
					name: "brief",
					source: "artifacts/brief.json",
					sourceRevision: "sha256:abc123",
				},
			],
			usedNext: ["publish"],
		};
		await h.step.do(
			"summarize",
			{ timeout: "1 minute", tedix },
			() => "summary",
		);
		await h.step.do("secret", { sensitive: "output", tedix }, () => "summary");

		expect(h.nativeConfigs).toEqual([
			{ timeout: "1 minute" },
			{ sensitive: "output" },
		]);
		expect(
			h.artifacts.get("epochs/2/steps/x:summarize/1/attempts/1.json"),
		).toMatchObject({
			authorMetadata: tedix,
		});
		const receipt = h.artifacts.get(
			"epochs/2/steps/x:secret/1/attempts/1.json",
		);
		expect(receipt).toBeDefined();
		expect(JSON.stringify(receipt)).not.toMatch(
			/Summarize the brief|artifacts\/brief\.json/,
		);
	});

	test("rejects unsupported or oversized author lineage before calling the engine", async () => {
		const h = harness();
		for (const tedix of [
			{ inputs: [{ source: "source", inferredRevision: "no" }] },
			{ inputs: Array.from({ length: 21 }, () => ({ source: "source" })) },
		]) {
			await expect(h.step.do("invalid", { tedix }, () => null)).rejects.toThrow(
				"WORKFLOW_INVALID_STEP_METADATA",
			);
		}
		expect(h.nativeConfigs).toBeEmpty();
	});
});

import { env } from "cloudflare:workers";
import { introspectWorkflowInstance } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import type { CallbackFixtureOptions } from "./pi-runtime/workflow-callback-fixture";

type Proof = {
	result?: { text: string };
	error?: string;
	sameFailure: boolean;
	callbacks: { route: string; callback: Record<string, unknown> }[];
	disposed: number[];
	names: string[];
	attempts: string[];
	forgedEqualityCalls: number;
	stats: {
		modelCalls: number;
		cachedAttempts: number;
		freshAttempts: number;
		gets: number;
	};
};
async function probe(params: CallbackFixtureOptions = {}) {
	const binding = (
		env as unknown as { WORKFLOW_CALLBACK: Workflow<CallbackFixtureOptions> }
	).WORKFLOW_CALLBACK;
	const id = crypto.randomUUID();
	await using instance = await introspectWorkflowInstance(binding, id);
	await binding.create({ id, params });
	await instance.waitForStatus("complete");
	return (await instance.getOutput()) as Proof;
}

it("passes the actual native Workflow instance through the admitted parent boundary", async () => {
	const f = await probe({ dispatchJournal: "matching" });
	expect(f.error).toBeUndefined();
	expect(f.result?.text).toBe("fixture response");
	expect(f.stats.modelCalls).toBe(1);
});

it("re-drives a workstation turn on a fresh parent after an isolate reset", async () => {
	const f = await probe({ turnResetOnce: true });
	expect(f.error).toBeUndefined();
	expect(f.result?.text).toBe("fixture response");
	expect(f.stats.modelCalls).toBe(2);
});

for (const settled of [false, true]) {
	it.each([
		[
			"wrong-instance",
			"Native workflow instance changed from admitted dispatch",
		],
		["missing-id", "Native workflow instance changed from admitted dispatch"],
		["changed-input", "Native workflow input changed from admitted dispatch"],
		["missing-journal", "Native workflow admitted dispatch is missing"],
	] as const)(
		`rejects native %s before inference or settled replay (settled=${settled})`,
		async (dispatchJournal, error) => {
			const f = await probe({ dispatchJournal, settled });
			expect(f.error).toContain(error);
			expect(f.stats.modelCalls).toBe(0);
		},
	);
}

it("returns a settled native turn only for its original dispatch", async () => {
	const f = await probe({ dispatchJournal: "matching", settled: true });
	expect(f.error).toBeUndefined();
	expect(f.result?.text).toBe("settled response");
	expect(f.stats.modelCalls).toBe(0);
});

it("completes through a Durable Object binding with no local disposer", async () => {
	const f = await probe({ nonDisposableStub: true });
	expect(f.error).toBeUndefined();
	expect(f.result?.text).toBe("fixture response");
	expect(f.callbacks).toHaveLength(1);
});

it("renews the SDK workflow stub after a reset and delivers completion once", async () => {
	const f = await probe({ cached: true, poisonCached: true });
	expect(f.error).toBeUndefined();
	expect(f.stats).toMatchObject({
		modelCalls: 1,
		cachedAttempts: 1,
		freshAttempts: 1,
	});
	expect(f.callbacks).toEqual([
		{
			route: "root",
			callback: {
				workflowName: "CHAT_TURN_WORKFLOW",
				workflowId: "callback-fixture",
				type: "complete",
				result: { text: "fixture response" },
				timestamp: expect.any(Number),
			},
		},
	]);
});
it("delivers canonical completion through a fresh matching root without repeating the model", async () => {
	const f = await probe({ poisonCached: true });
	expect(f.result?.text).toBe("fixture response");
	expect(f.stats).toEqual({
		modelCalls: 1,
		cachedAttempts: 0,
		freshAttempts: 1,
		gets: 4,
	});
	expect(f.disposed).toEqual([1, 2, 3, 0]);
	expect(f.names.at(-1)).toBe("__agent_reportComplete_0");
	expect(f.callbacks).toEqual([
		{
			route: "root",
			callback: {
				workflowName: "CHAT_TURN_WORKFLOW",
				workflowId: "callback-fixture",
				type: "complete",
				result: f.result,
				timestamp: expect.any(Number),
			},
		},
	]);
});
it.each([
	{ agentName: "missing" },
	{ agentName: "different" },
	{ agentName: "missing", facet: true },
	{ facet: true },
	{ otherBinding: true },
	{ rpcShapedId: true },
])(
	"retains SDK callback routing for an unverified origin %s",
	async (options) => {
		const f = await probe(options);
		expect(f.error).toBeUndefined();
		expect(f.stats.cachedAttempts).toBe(1);
		expect(f.stats.freshAttempts).toBe(0);
		expect(f.forgedEqualityCalls).toBe(0);
		expect(f.callbacks[0]?.route).toBe(options.facet ? "facet" : "root");
	},
);
it("uses only existing one-shot deployment reset recovery for callback delivery", async () => {
	const f = await probe({
		freshCallbackError: "Durable Object reset because its code was updated.",
	});
	expect(f.error).toBeUndefined();
	expect(f.stats.modelCalls).toBe(1);
	expect(f.stats.freshAttempts).toBe(2);
	expect(f.callbacks).toHaveLength(1);
	expect(f.disposed).toEqual([1, 2, 3, 4, 0]);
});
it("preserves the error callback payload without retrying the failed turn", async () => {
	const failure = "fixture deterministic failure";
	const f = await probe({ turnError: failure });
	expect(f.error).toBe(failure);
	expect(f.sameFailure).toBe(true);
	expect(f.stats.modelCalls).toBe(1);
	expect(f.callbacks).toEqual([
		{
			route: "root",
			callback: {
				workflowName: "CHAT_TURN_WORKFLOW",
				workflowId: "callback-fixture",
				type: "error",
				error: failure,
				timestamp: expect.any(Number),
			},
		},
	]);
	expect(f.disposed).toEqual([1, 2, 3, 0]);
});

it("does not immediately retry a memory-reset callback or replace its original error", async () => {
	const failure =
		"Durable Object's isolate exceeded its memory limit and was reset.";
	const f = await probe({ freshCallbackError: failure });
	expect(f.error).toBe(failure);
	expect(f.sameFailure).toBe(true);
	expect(f.attempts).toEqual(["complete", "error"]);
	expect(f.stats.modelCalls).toBe(1);
	expect(f.callbacks[0]?.callback.type).toBe("error");
});

import { expect, test } from "bun:test";
import type { TedixHomeClient } from "./home-client";
import type { CliOptions } from "./shared";
import { buildOps } from "./turn-context";

const DELEGATED_RUN = {
	run: {
		id: "run-1",
		status: "completed",
		conversationId: "conversation-1",
		delegatedTediId: "tedi-1",
		childRunId: "child-1",
	},
};

function inspectFixture(
	run: unknown,
	reads: Record<string, () => Promise<unknown>> = {},
) {
	const calls: Array<[string, unknown]> = [];
	let active = 0;
	let peak = 0;
	const client = new Proxy(
		{},
		{
			get: (_target, name: string) => async (input: unknown) => {
				calls.push([name, input]);
				if (name === "readHomeRun") return run;
				peak = Math.max(peak, ++active);
				try {
					return await (reads[name]?.() ?? Promise.resolve({ from: name }));
				} finally {
					active--;
				}
			},
		},
	) as TedixHomeClient;
	const ops = buildOps(client, {} as CliOptions, "never" as never);
	return { calls, inspect: () => ops.inspect("run-1"), peak: () => peak };
}

test("inspect keeps reading while one trace is paused", async () => {
	const trace = Promise.withResolvers<unknown>();
	const evidenceRead = Promise.withResolvers<void>();
	const lastRead = Promise.withResolvers<void>();
	const fixture = inspectFixture(DELEGATED_RUN, {
		listKernelTraceBundles: () => trace.promise,
		readChildRunEvidence: async () => {
			evidenceRead.resolve();
			throw new Error("evidence unavailable");
		},
		readDelegatedTediTraces: async () => {
			lastRead.resolve();
			return { from: "readDelegatedTediTraces" };
		},
	});
	const inspecting = fixture.inspect();
	await evidenceRead.promise;
	await lastRead.promise;
	trace.resolve({ from: "listKernelTraceBundles" });
	const bundle = await inspecting;

	expect(fixture.calls[0]?.[0]).toBe("readHomeRun");
	expect(fixture.peak()).toBe(3);
	expect(Object.keys(bundle)).toEqual([
		"homeRunId",
		"run",
		"summary",
		"traceBundles",
		"convergedTrace",
		"childTree",
		"childEvidenceError",
		"tediTraceBundles",
	]);
	expect(bundle.childEvidenceError).toContain("evidence unavailable");
	expect(bundle.traceBundles).toEqual({ from: "listKernelTraceBundles" });
	expect(Object.fromEntries(fixture.calls)).toMatchObject({
		listKernelTraceBundles: { limit: 20, runId: "run-1" },
		readDelegatedTediTraces: { limit: 10, runId: "child-1", tediId: "tedi-1" },
	});
});

test("inspect skips child reads when the run names no child", async () => {
	const fixture = inspectFixture({ run: { id: "run-1", status: "completed" } });
	await fixture.inspect();
	expect(fixture.calls.map(([name]) => name)).toEqual([
		"readHomeRun",
		"listKernelTraceBundles",
		"readHomeTrace",
	]);
});

test("inspect says the children are unknown when the run itself was cut off", async () => {
	const fixture = inspectFixture({
		result: { __tedix_truncated: true, preview: '{"run":' },
	});
	const bundle = await fixture.inspect();
	expect(bundle).toMatchObject({
		summary: null,
		childTreeError: expect.stringContaining("too large"),
		childEvidenceError: expect.stringContaining("too large"),
		tediTraceBundlesError: expect.stringContaining("too large"),
	});
});

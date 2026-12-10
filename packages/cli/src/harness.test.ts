import { describe, expect, it, spyOn } from "bun:test";
import { runHarnessCommand } from "./harness";

async function run(reply: unknown, positionals: string[], json = false) {
	const calls: string[] = [];
	const log = spyOn(console, "log").mockImplementation(() => {});
	const err = spyOn(console, "error").mockImplementation(() => {});
	try {
		const code = await runHarnessCommand({
			json,
			positionals,
			limit: 5,
			client: {
				runCode: async (source: string) => {
					calls.push(source);
					return reply;
				},
			},
		});
		return {
			code,
			calls,
			out: log.mock.calls.map((c) => String(c[0])).join("\n"),
			err: err.mock.calls.map((c) => String(c[0])).join("\n"),
		};
	} finally {
		log.mockRestore();
		err.mockRestore();
	}
}

describe("tedix harness", () => {
	const bundles = {
		bundles: [
			{
				id: "b1",
				runId: "run-1",
				harnessVersionId: "hv-1",
				createdAt: "2026-12-09T10:00:00Z",
				outcome: "success",
				summary: "Fixed the build",
			},
		],
	};
	const runs = {
		runs: [
			{
				id: "r1",
				harnessVersionId: "hv-1",
				lane: "validation",
				passed: 3,
				total: 4,
				meanScore: 0.75,
				eligible: false,
				createdAt: "2026-12-09T11:00:00Z",
			},
		],
	};

	it("lists traces through the tedi's namespace", async () => {
		const r = await run(bundles, ["traces", "cto"]);
		expect(r.code).toBe(0);
		expect(r.calls[0]).toContain('cto.list_harness_trace_bundles({"limit":5})');
		expect(r.out).toContain("run-1");
		expect(r.out).toContain("success");
	});

	it("lists evals and prints raw JSON with --json", async () => {
		const table = await run(runs, ["evals", "cto"]);
		expect(table.out).toContain("3/4");
		expect(table.out).toContain("no");
		const json = await run(runs, ["evals", "cto"], true);
		expect(JSON.parse(json.out)).toEqual(runs);
	});

	it("rejects a missing tedi", async () => {
		const r = await run(bundles, ["traces"]);
		expect(r.code).toBe(1);
		expect(r.calls).toHaveLength(0);
	});
});

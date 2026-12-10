import { describe, expect, it, spyOn } from "bun:test";
import { runHarnessCommand } from "./harness";

async function run(
	reply: unknown,
	positionals: string[],
	json = false,
	base?: string,
) {
	const calls: string[] = [];
	const log = spyOn(console, "log").mockImplementation(() => {});
	const err = spyOn(console, "error").mockImplementation(() => {});
	try {
		const code = await runHarnessCommand({
			json,
			positionals,
			limit: positionals[0] === "promote" ? undefined : 5,
			base,
			client: {
				runCode: async (source: string) => {
					calls.push(source);
					return Array.isArray(reply) ? reply[calls.length - 1] : reply;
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

	it("lists versions through the tedi's namespace", async () => {
		const r = await run(
			{
				versions: [
					{
						id: "hv-2",
						version: "2",
						promotionStatus: "active",
						createdAt: "2026-12-09T12:00:00Z",
						reason: "model swap",
					},
				],
			},
			["versions", "cto"],
		);
		expect(r.calls[0]).toContain('cto.list_harness_versions({"limit":5})');
		expect(r.out).toContain("hv-2");
		expect(r.out).toContain("active");
		expect(r.out).toContain("model swap");
	});

	it("compares a version and prints the component diffs", async () => {
		const comparison = {
			base: { id: "hv-1", version: "1", promotionStatus: "active" },
			candidate: { id: "hv-2", version: "2", promotionStatus: "proposed" },
			componentDiffs: [
				{ component: "model", base: "a1", candidate: "b2", status: "changed" },
				{ component: "policy", base: null, candidate: "p9", status: "added" },
			],
			changed: true,
		};
		const r = await run(comparison, ["compare", "cto", "hv-2"], false, "hv-1");
		expect(r.code).toBe(0);
		expect(r.calls[0]).toContain(
			'cto.compare_harness_versions({"candidateHarnessVersionId":"hv-2","baseHarnessVersionId":"hv-1"})',
		);
		expect(r.out).toContain("2 component changes");
		expect(r.out).toMatch(/model\s+changed\s+a1\s+b2/);
		expect(r.out).toMatch(/policy\s+added\s+-\s+p9/);
		const json = await run(comparison, ["compare", "cto", "hv-2"], true);
		expect(JSON.parse(json.out)).toEqual(comparison);
		expect(json.calls[0]).not.toContain("baseHarnessVersionId");
	});

	it("says so when nothing changed or there is no active base", async () => {
		const r = await run(
			{
				base: null,
				candidate: { id: "hv-2", version: "2" },
				componentDiffs: [],
				changed: false,
			},
			["compare", "cto", "hv-2"],
		);
		expect(r.out).toContain("no active version");
		expect(r.out).toContain("No component changes.");
	});

	it("requires a version for compare and rejects --base elsewhere", async () => {
		const missing = await run({}, ["compare", "cto"]);
		expect(missing.code).toBe(1);
		const stray = await run({}, ["versions", "cto"], false, "hv-1");
		expect(stray.code).toBe(1);
		expect(missing.calls.length + stray.calls.length).toBe(0);
	});

	it("rejects a missing tedi", async () => {
		const r = await run(bundles, ["traces"]);
		expect(r.code).toBe(1);
		expect(r.calls).toHaveLength(0);
	});

	const candidate = { candidate: { promotionStatus: "proposed" } };
	const promoteArgs = ["promote", "test-tedi", "hv-2"];

	it("checks the tedi and requests one promotion, then prints the decision", async () => {
		const r = await run(
			[
				candidate,
				{
					decision: {
						harnessVersionId: "hv-2",
						nextStatus: "evaluated",
						advanced: true,
						applied: true,
						reasons: ["Validation passed"],
					},
				},
			],
			promoteArgs,
		);
		expect(r.code).toBe(0);
		expect(r.calls).toEqual([
			'async () => await test_tedi.compare_harness_versions({"candidateHarnessVersionId":"hv-2","_fields":["candidate.promotionStatus"]})',
			'async () => await test_tedi.promote_harness_version({"harnessVersionId":"hv-2"})',
		]);
		expect(r.out).toBe(
			"From: proposed\nTo: evaluated\nApplied: yes\nReason: Validation passed",
		);
	});

	it("reports an unmet eval gate as an unapplied decision in JSON", async () => {
		const r = await run(
			[
				candidate,
				{
					decision: {
						harnessVersionId: "hv-2",
						nextStatus: "proposed",
						advanced: false,
						applied: false,
						reasons: ["No eval results"],
					},
				},
			],
			promoteArgs,
			true,
		);
		expect(r.code).toBe(0);
		expect(JSON.parse(r.out)).toEqual({
			from: "proposed",
			to: "proposed",
			applied: false,
			reasons: ["No eval results"],
		});
	});

	it("does not promote a version missing from the named tedi", async () => {
		const r = await run(
			{ code: "NOT_FOUND", status: 404, message: "Harness version not found" },
			promoteArgs,
		);
		expect(r.code).toBe(1);
		expect(r.calls).toHaveLength(1);
		expect(r.err).toBe("Harness version not found");
	});

	it("reports a version that disappears before promotion", async () => {
		const r = await run([candidate, { decision: null }], promoteArgs);
		expect(r.code).toBe(1);
		expect(r.err).toBe("Harness version hv-2 not found for test-tedi");
	});

	it("reports a denied write without claiming a promotion or retrying", async () => {
		const r = await run(
			[
				candidate,
				{
					executionId: "exec-1",
					result: { ok: false, error: "Missing scope mcp:tedis.write" },
				},
			],
			promoteArgs,
		);
		expect(r.code).toBe(1);
		expect(r.calls).toHaveLength(2);
		expect(r.err).toBe("Missing scope mcp:tedis.write");
		expect(r.out).toBe("");
	});
});

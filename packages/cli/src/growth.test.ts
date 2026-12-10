import { describe, expect, it, spyOn } from "bun:test";
import { runGrowthCommand } from "./growth";

const TEDI = "11111111-1111-4111-8111-111111111111";

const metrics = (facts: number, autonomyRate: number) => ({
	facts,
	avgConfidence: 0.85,
	skills: 4,
	avgRevision: 2.5,
	muscles: 1,
	avgUsage: 3,
	domains: 2,
	autonomyRate,
	expertiseLevels: {},
});

async function run(
	reply: unknown,
	positionals: string[],
	json = false,
	fail?: Error,
) {
	const calls: string[] = [];
	const log = spyOn(console, "log").mockImplementation(() => {});
	const err = spyOn(console, "error").mockImplementation(() => {});
	try {
		const code = await runGrowthCommand({
			json,
			positionals,
			client: {
				runCode: async (source: string) => {
					calls.push(source);
					if (fail) throw fail;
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

describe("tedix growth", () => {
	const page = {
		data: [
			{ snapshotDate: "2026-12-08", metrics: metrics(120, 0.5) },
			{ snapshotDate: "2026-12-01", metrics: metrics(100, 0.25) },
		],
		pagination: { hasMore: false },
	};

	it("prints a compact trend table", async () => {
		const r = await run(page, ["list", TEDI]);
		expect(r.code).toBe(0);
		expect(r.calls[0]).toContain("growth.list_growth_snapshots");
		const lines = r.out.split("\n");
		expect(lines[0]).toMatch(/^date\s+facts\s+conf/);
		expect(lines[1]).toMatch(/^2026-12-08\s+120\s+0\.85/);
		expect(lines[2]).toMatch(/^2026-12-01\s+100/);
	});

	it("prints the raw page with --json", async () => {
		const r = await run(page, ["list", TEDI], true);
		expect(JSON.parse(r.out)).toEqual(page);
	});

	it("says so for an empty list", async () => {
		const r = await run({ data: [], pagination: {} }, ["list", TEDI]);
		expect(r.code).toBe(0);
		expect(r.out).toBe("No growth snapshots.");
	});

	it("explains the missing scope on record", async () => {
		const r = await run(
			null,
			["record", TEDI, TEDI, "2026-12-09", JSON.stringify(metrics(1, 0))],
			false,
			new Error("missing scope platform:admin"),
		);
		expect(r.code).toBe(1);
		expect(r.err).toContain("platform:admin");
	});

	it("rejects a missing tedi id", async () => {
		const r = await run(null, ["list"]);
		expect(r.code).toBe(1);
		expect(r.calls).toHaveLength(0);
	});
});

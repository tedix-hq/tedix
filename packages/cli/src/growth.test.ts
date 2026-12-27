import { describe, expect, it, spyOn } from "bun:test";
import { runGrowthCommand } from "./growth";

const TEDI = "11111111-1111-4111-8111-111111111111";

const snapshot = (snapshotDate: string, facts: number) => ({
	snapshotDate,
	metrics: {
		facts,
		avgConfidence: 0.85,
		skills: 4,
		avgRevision: 2.5,
		muscles: 1,
		avgUsage: 3,
		domains: 2,
		autonomyRate: 0.5,
		expertiseLevels: { billing: "expert" },
	},
});
const page = {
	data: [snapshot("2026-12-08", 120), snapshot("2026-12-01", 100)],
	pagination: { hasMore: false },
};

async function run(
	reply: (source: string) => unknown,
	positionals: string[],
	json = false,
) {
	const calls: string[] = [];
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		const code = await runGrowthCommand({
			json,
			positionals,
			client: {
				runCode: async (source: string) => {
					calls.push(source);
					return reply(source);
				},
			},
		});
		return { code, calls, out: log.mock.calls.map((c) => c[0]).join("\n") };
	} finally {
		log.mockRestore();
	}
}

/** A gateway that keeps any reply with expertise levels behind a handle. */
const text = JSON.stringify(page);
function largeHistory(source: string) {
	const read = /read_result\(.*"offset":(\d+),"limit":(\d+)/.exec(source);
	if (read) {
		const offset = Number(read[1]);
		const end = Math.min(offset + Math.min(100, Number(read[2])), text.length);
		return {
			result: {
				text: text.slice(offset, end),
				total: text.length,
				...(end < text.length ? { nextOffset: end } : {}),
			},
		};
	}
	if (source.includes("_fields")) return { result: page };
	return {
		result: {
			__tedix_result_handle: true,
			handle: "kept",
			total: text.length,
			preview: text.slice(0, 20),
		},
	};
}

describe("tedix growth", () => {
	it("prints the table without asking for expertise levels", async () => {
		const r = await run(largeHistory, ["list", TEDI]);
		expect(r.code).toBe(0);
		expect(r.calls).toHaveLength(1);
		expect(r.calls[0]).toContain("data.metrics.autonomyRate");
		expect(r.calls[0]).not.toContain("expertiseLevels");
		const lines = r.out.split("\n");
		expect(lines[0]).toMatch(/^date\s+facts\s+conf/);
		expect(lines[1]).toMatch(/^2026-12-08\s+120\s+0\.85/);
		expect(lines[2]).toMatch(/^2026-12-01\s+100/);
	});

	it("pages a large history back in full with --json", async () => {
		const r = await run(largeHistory, ["list", TEDI], true);
		expect(r.code).toBe(0);
		expect(JSON.parse(r.out)).toEqual(page);
	});

	it("says so for an empty list and a tedi without a latest snapshot", async () => {
		const list = await run(() => ({ result: { data: [] } }), ["list", TEDI]);
		expect(list).toMatchObject({ code: 0, out: "No growth snapshots." });
		const latest = await run(
			() => ({ result: { data: null } }),
			["latest", TEDI],
		);
		expect(latest).toMatchObject({ code: 0, out: "No growth snapshots." });
	});
});

import { expect, it, vi } from "vite-plus/test";
vi.mock("@/lib/api", () => ({ osApi: {} }));
import { collectChangeRecords } from "./workspace-change-records-panel";

function page(sequences: number[], next: number | null) {
	return {
		workspaceId: "11111111-1111-4111-8111-111111111111",
		from: "2026-12-01T00:00:00.000Z",
		until: "2026-12-08T00:00:00.000Z",
		exportedAt: "2026-12-10T00:00:00.000Z",
		count: 5,
		records: sequences.map((sequence) => ({
			id: `r-${sequence}`,
			sequence,
			recordedAt: "2026-12-02T10:00:00.000Z",
			resource: "docs",
			operation: "write",
		})),
		nextAfterSequence: next,
	};
}

it("export follows nextAfterSequence through every page", async () => {
	const pages = new Map([
		[undefined, page([1, 2], 2)],
		[2, page([3, 4], 4)],
		[4, page([5], null)],
	]);
	const calls: Array<number | undefined> = [];
	const result = await collectChangeRecords(async (after) => {
		calls.push(after);
		return pages.get(after)!;
	});
	expect(calls).toEqual([undefined, 2, 4]);
	expect(result.records.map((r) => r.sequence)).toEqual([1, 2, 3, 4, 5]);
	expect(result.count).toBe(5);
	expect(result.nextAfterSequence).toBeNull();
});

import { expect, it } from "vite-plus/test";
import { countFiles, readFilePart } from "./billing-answer-files";
import type { ProductionReportRunInput } from "./production-reports-types";

it("reads every saved text file once, over several pages and calls", async () => {
	const files = new Map(
		Array.from({ length: 20 }, (_, at) => [
			`agent_${String(at).padStart(2, "0")}/note.md`,
			at === 11 ? "get_org_usage returned 4177 credits." : "Nothing here.",
		]),
	);
	files.set("evidence/table.csv", "Call get_org_usage first.");
	files.set("evidence/photo.png", "get_org_usage returned 4177 credits.");
	let read = 0;
	const uploaded = (key: string) =>
		new Date(key.startsWith("evidence/") ? "2026-12-26" : "2026-12-24");
	const bucket = {
		list: async ({ startAfter = "" }) => {
			const left = [...files.keys()].sort().filter((key) => key > startAfter);
			return {
				objects: left
					.slice(0, 8)
					.map((key) => ({ key, size: 10, uploaded: uploaded(key) })),
				truncated: left.length > 8,
			};
		},
		get: async (key: string) => {
			read++;
			return { text: async () => files.get(key) };
		},
	};
	const totals: Record<string, number> = {};
	let pages = 0;
	let cursor: string | null = "";
	while (cursor !== null) {
		const stopAt = read + 1;
		const page = await countFiles(
			{
				cursor,
				context: { env: { R2_BUCKET: bucket } },
				// Time runs out after the first list of each page.
				get deadline() {
					return read >= stopAt ? 0 : Date.now() + 10_000;
				},
			} as unknown as ProductionReportRunInput,
			"R2_BUCKET",
			(_name, keys) => readFilePart(bucket as unknown as R2Bucket, keys),
		);
		pages++;
		for (const row of page.rows)
			for (const name of ["filesRead", "rows", "quoting"])
				totals[`${row.table} ${name}`] =
					(totals[`${row.table} ${name}`] ?? 0) + Number(row[name] ?? 0);
		cursor = page.nextCursor;
	}
	expect({ read, pages }).toEqual({ read: 21, pages: 3 });
	expect(totals).toEqual({
		"by owner filesRead": 20,
		"by owner rows": 1,
		"by owner quoting": 1,
		"evidence filesRead": 1,
		"evidence rows": 1,
		"evidence quoting": 0,
	});

	// The next count reads only what was saved since.
	const later = await countFiles(
		{
			context: { env: { R2_BUCKET: bucket } },
			deadline: Date.now() + 10_000,
		} as unknown as ProductionReportRunInput,
		"R2_BUCKET",
		(_name, keys) => readFilePart(bucket as unknown as R2Bucket, keys),
		"2026-12-25T00:00:00.000Z",
	);
	expect(later.rows).toEqual([
		{ store: "files R2_BUCKET", table: "evidence", filesRead: 1, rows: 1 },
	]);
});

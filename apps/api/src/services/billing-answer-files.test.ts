import { expect, it } from "vite-plus/test";
import { countFiles, FILES_CURSOR } from "./billing-answer-files";
import type { ProductionReportRunInput } from "./production-reports-types";

it("reads every saved text file once, also when it stops in the middle of a page", async () => {
	const files = new Map(
		Array.from({ length: 20 }, (_, at) => [
			`agent_${String(at).padStart(2, "0")}/note.md`,
			at === 11 ? "get_org_usage returned 4177 credits." : "Nothing here.",
		]),
	);
	files.set("evidence/table.csv", "Call get_org_usage first.");
	files.set("evidence/photo.png", "get_org_usage returned 4177 credits.");
	let read = 0;
	const bucket = {
		list: async ({ startAfter = "" }) => ({
			objects: [...files.keys()]
				.sort()
				.filter((key) => key > startAfter)
				.map((key) => ({ key, size: 10 })),
			truncated: false,
		}),
		get: async (key: string) => {
			read++;
			return { text: async () => files.get(key) };
		},
	};
	const totals: Record<string, number> = {};
	let cursor: string | null = `${FILES_CURSOR}0`;
	while (cursor?.startsWith(`${FILES_CURSOR}0`)) {
		const stopAt = read + 1;
		const page = await countFiles({
			cursor,
			context: { env: { R2_BUCKET: bucket } },
			// Time runs out after the first batch of each page.
			get deadline() {
				return read >= stopAt ? 0 : Date.now() + 10_000;
			},
		} as unknown as ProductionReportRunInput);
		for (const row of page.rows)
			for (const name of ["filesRead", "rows", "quoting"])
				totals[`${row.table} ${name}`] =
					(totals[`${row.table} ${name}`] ?? 0) + Number(row[name] ?? 0);
		cursor = page.nextCursor;
	}
	expect(read).toBe(21);
	expect(totals).toEqual({
		"by owner filesRead": 20,
		"by owner rows": 1,
		"by owner quoting": 1,
		"evidence filesRead": 1,
		"evidence rows": 1,
		"evidence quoting": 0,
	});
	expect(cursor).toBe(`${FILES_CURSOR}1`);
});

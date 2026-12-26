import { keepOriginal } from "@tedix/db/queries/billing-figure-withholding";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import { expect, it, vi } from "vite-plus/test";
import { countFiles, readFilePart } from "./billing-answer-files";
import type { ProductionReportRunInput } from "./production-reports-types";

vi.mock("@tedix/db/queries/billing-figure-withholding", () => ({
	keepOriginal: vi.fn(),
	findFileOrganization: async () => "org_a",
}));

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
			return { size: 10, text: async () => files.get(key) };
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
		"other files filesRead": 20,
		"other files rows": 1,
		"other files quoting": 1,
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

it("resumes within a listing when an archive exceeds the page budget", async () => {
	const files = [
		"a.txt",
		"pg-archive/large.parquet",
		"pg-archive/next.parquet",
		"z.txt",
	];
	const bucket = {
		list: async ({ startAfter }: { startAfter: string }) => ({
			objects: files
				.filter((key) => key > startAfter)
				.map((key) => ({
					key,
					uploaded: new Date(),
					size: key.includes("large") ? 16 * 1024 * 1024 : 1,
				})),
			truncated: false,
		}),
	};
	const seen: string[][] = [];
	let cursor: string | null = "";
	for (let i = 0; i < 4 && cursor !== null; i++) {
		const page = await countFiles(
			{
				cursor,
				context: { env: { R2_BUCKET: bucket } },
				deadline: Date.now() + 10000,
			} as unknown as ProductionReportRunInput,
			"R2_BUCKET",
			async (_, keys) => {
				seen.push(keys);
				return { counts: {}, quoting: [] };
			},
		);
		cursor = page.nextCursor;
	}
	expect(cursor).toBeNull();
	expect(seen).toEqual([files.slice(0, 1), files.slice(1, 2), files.slice(2)]);
});

it("finds a quoted answer in archived rows, over any chunk of the file", async () => {
	const file = (details: string) =>
		encodeParquet(
			[
				{ name: "id", type: "string" },
				{ name: "details", type: "string" },
			],
			[
				{ id: "a", details: '{"cost":"9 credits"}' },
				{ id: "b", details },
				{ id: "c", details: "Nothing here." },
			],
		);
	const files = new Map([
		[
			"pg-archive/v1/audit_events/o/1.parquet",
			file('{"tool":"get_org_usage"}'),
		],
		[
			"pg-archive/v1/audit_events/o/2.parquet",
			file('{"note":"get_org_usage returned 4177 credits."}'),
		],
	]);
	for (const size of [1, 7, 10_000]) {
		const bucket = {
			get: async (key: string) => ({
				size: 10,
				body: new ReadableStream({
					start(controller) {
						const bytes = files.get(key)!;
						for (let at = 0; at < bytes.length; at += size)
							controller.enqueue(bytes.slice(at, at + size));
						controller.close();
					},
				}),
			}),
		} as unknown as R2Bucket;
		expect(await readFilePart(bucket, [...files.keys()])).toEqual({
			counts: { "pg-archive": { filesRead: 2, rows: 2, quoting: 1 } },
			quoting: ["pg-archive/v1/audit_events/o/2.parquet"],
		});
	}
});

it("takes quoted answers out of files, but not out of those read by checksum", async () => {
	const quote = "get_org_usage returned 4177 credits.";
	const log = [{ text: "Hello" }, { text: quote, id: 7 }]
		.map((line) => JSON.stringify(line))
		.join("\n");
	const zipped = new Uint8Array(
		await new Response(
			new Blob([JSON.stringify({ body: quote })])
				.stream()
				.pipeThrough(new CompressionStream("gzip")),
		).arrayBuffer(),
	);
	const files = new Map<string, string | Uint8Array>([
		["agent-session-events/v1/a.json.gz", zipped],
		["d1-archive/v1/a.ndjson.gz", zipped],
		["tedi_a/harness/runs/1/events.jsonl", log],
		["zz/other.md", quote],
	]);
	const bucket = {
		list: async () => ({
			objects: [...files.keys()].map((key) => ({ key, uploaded: new Date() })),
			truncated: false,
		}),
		get: async (key: string) => {
			const saved = files.get(key)!;
			return {
				size: saved.length,
				uploaded: new Date(),
				body: new Blob([saved as BlobPart]).stream(),
				text: async () => saved,
			};
		},
		put: async (key: string, text: string) => files.set(key, text),
	};
	const count = async (range: string) =>
		(
			await countFiles(
				{
					context: { env: { R2_BUCKET: bucket } },
					deadline: Date.now() + 10_000,
				} as unknown as ProductionReportRunInput,
				range,
				(_name, keys) => readFilePart(bucket as unknown as R2Bucket, keys),
			)
		).rows
			.map(({ table, quoting, cleaned }) => ({ table, quoting, cleaned }))
			.sort((a, b) => String(a.table).localeCompare(String(b.table)));
	expect(await count("R2_BUCKET -d")).toEqual([
		{ table: "agent-session-events", quoting: 1, cleaned: undefined },
	]);
	expect(await count("R2_BUCKET -")).toEqual([
		{ table: "agent-session-events", quoting: 1, cleaned: undefined },
		{ table: "archived database rows", quoting: 1, cleaned: undefined },
		{ table: "other files", quoting: 1, cleaned: undefined },
		{ table: "recorded agent runs", quoting: 1, cleaned: 1 },
	]);
	expect(files.get("tedi_a/harness/runs/1/events.jsonl")).toBe(
		'{"text":"Hello"}\n{"text":"get_org_usage returned [see /usage].","id":7}',
	);
	expect(files.get("agent-session-events/v1/a.json.gz")).toBe(zipped);
	expect(vi.mocked(keepOriginal).mock.calls.map(([, kept]) => kept)).toEqual([
		expect.objectContaining({
			key: "tedi_a/harness/runs/1/events.jsonl",
			organizationId: "org_a",
			record: { text: log },
		}),
	]);
});

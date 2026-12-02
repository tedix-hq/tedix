import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { exportArchiveLake } from "./archive-lake";
import { exportD1ToLake } from "./archive-lake-export";
import { sha256 } from "./history-export";

test("archive lake reconciles UTC partitions and publishes receipts only after verified writes", async () => {
	const rows = [
		{
			id: "first",
			__rowid: 42,
			organization_id: "org-a",
			action: "read",
			timestamp: 1767311999,
		},
		{
			id: "last",
			__rowid: 18,
			organization_id: "org-a",
			action: "write",
			timestamp: 1767312000,
		},
	];
	const input = gzipSync(
		`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
	);
	const inputSha = sha256(input);
	const key = `d1-archive/v1/audit_events/org-a/2026-01-01/first-last-${inputSha}.ndjson.gz`;
	const stored = new Map<string, Uint8Array>();
	let sourceReads = 0;
	let corrupt = true;
	const source = {
		list: async ({ prefix }: { prefix: string }) => ({
			contents: key.startsWith(prefix) ? [{ key }] : [],
		}),
		get: async () => {
			sourceReads++;
			return input;
		},
	};
	const destination = {
		list: async () => ({ contents: [] }),
		readJson: async (key: string) => {
			const body = stored.get(key);
			return body ? JSON.parse(new TextDecoder().decode(body)) : null;
		},
		get: async (key: string) => (corrupt ? new Uint8Array() : stored.get(key)!),
		put: async (key: string, value: Uint8Array) => {
			stored.set(key, value);
		},
	};
	await expect(exportArchiveLake(source, destination)).rejects.toThrow(
		"read-back digest mismatch",
	);
	expect([...stored.keys()].filter((key) => key.endsWith(".json"))).toEqual([]);

	corrupt = false;
	const totals = await exportArchiveLake(source, destination);
	expect(totals.find(({ table }) => table === "audit_events")).toEqual({
		table: "audit_events",
		sourceObjects: 1,
		days: [
			{
				day: "2026-01-01",
				store: "d1-archive",
				archiveRows: 1,
				parquetRows: 1,
			},
			{
				day: "2026-01-02",
				store: "d1-archive",
				archiveRows: 1,
				parquetRows: 1,
			},
		],
	});
	const files = [...stored].filter(([key]) => key.endsWith(".parquet"));
	expect(
		files.map(([, bytes]) =>
			decodeParquet(bytes).rows.map((row) => row.__rowid),
		),
	).toEqual([[42], [18]]);
	const receiptKey = [...stored.keys()].find((key) => key.endsWith(".json"))!;
	const receipt = await destination.readJson(receiptKey);
	expect(receipt.sourceSha256).toBe(inputSha);
	expect(
		receipt.partitions.map((part: { minRowid: number; maxRowid: number }) => [
			part.minRowid,
			part.maxRowid,
		]),
	).toEqual([
		[42, 42],
		[18, 18],
	]);
	expect(await exportArchiveLake(source, destination)).toEqual(totals);
	expect(sourceReads).toBe(2);
});

test("paced D1 export resumes from its cursor and its chunks convert with per-store day counts", async () => {
	const workEvents = Array.from({ length: 501 }, (_, i) => ({
		__rowid: i + 1,
		id: `evt-${String(i + 1).padStart(4, "0")}`,
		org_id: i % 2 ? "org-a" : "org-b",
		work_item_id: `w-${i % 7}`,
		event_type: "work.completed",
		occurred_at:
			i < 300 ? "2026-11-01T10:00:00.000Z" : "2026-11-02T10:00:00.000Z",
	}));
	const usage = [
		{
			__rowid: 9,
			id: "u1",
			tedi_id: "t-live",
			event_type: "invocation",
			created_at: "2026-11-01 08:00:00",
		},
		{
			__rowid: 10,
			id: "u2",
			tedi_id: "t-gone",
			event_type: "invocation",
			created_at: "2026-11-01 09:00:00",
		},
	];
	const fakeD1 =
		(tables: Record<string, Record<string, unknown>[]>) =>
		async (sql: string, params: (string | number | null)[]) => {
			if (/insert|update|delete/i.test(sql)) throw new Error("write");
			if (sql.includes("from tedis"))
				return [{ id: "t-live", organization_id: "org-a" }];
			const name = Object.keys(tables).find((t) => sql.includes(`"${t}"`));
			const rows = name ? tables[name]! : [];
			if (sql.includes("high_water"))
				return [{ high_water: rows.at(-1)?.__rowid ?? 0 }];
			const [after, highWater] = params as number[];
			return rows
				.filter(
					(row) =>
						(row.__rowid as number) > after! &&
						(row.__rowid as number) <= highWater!,
				)
				.slice(0, 500);
		};
	const stored = new Map<string, Uint8Array>();
	const bucket = {
		list: async ({ prefix }: { prefix: string }) => ({
			contents: [...stored.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
		}),
		get: async (key: string) => stored.get(key)!,
		put: async (key: string, value: Uint8Array) => {
			stored.set(key, value);
		},
		readJson: async (key: string) => {
			const body = stored.get(key);
			return body ? JSON.parse(new TextDecoder().decode(body)) : null;
		},
	};
	const run = (maxPages: number) =>
		exportD1ToLake({
			main: { binding: "DB", read: fakeD1({ work_events: workEvents }) },
			logs: [
				{ binding: "LOGS_DB", read: fakeD1({ tedi_usage_events: usage }) },
			],
			bucket,
			maxPages,
			sleep: async () => {},
		});
	const first = await run(1);
	expect(first.find((r) => r.table === "work_events")).toMatchObject({
		rows: 500,
		after: 500,
		stoppedBy: "page_budget",
	});
	const second = await run(1);
	expect(second.find((r) => r.table === "work_events")).toMatchObject({
		from: 500,
		rows: 1,
		after: 501,
		stoppedBy: "done",
	});
	expect(second.find((r) => r.table === "tedi_usage_events")?.rows).toBe(0);
	const usageKeys = [...stored.keys()].filter((key) =>
		key.startsWith("d1-export/v1/tedi_usage_events/"),
	);
	expect(usageKeys.map((key) => key.split("/")[4]).sort()).toEqual([
		"_unattributed",
		"org-a",
	]);

	const archive = {
		list: async () => ({ contents: [] }),
		get: async () => new Uint8Array(),
	};
	const totals = await exportArchiveLake(archive, bucket);
	expect(totals.find((t) => t.table === "work_events")?.days).toEqual([
		{ day: "2026-11-01", store: "DB", archiveRows: 300, parquetRows: 300 },
		{ day: "2026-11-02", store: "DB", archiveRows: 201, parquetRows: 201 },
	]);
	const parquet = [...stored].filter(
		([key]) =>
			key.startsWith("lake/v1/work_events/") && key.endsWith(".parquet"),
	);
	const ids = parquet.flatMap(([, bytes]) =>
		decodeParquet(bytes).rows.map((row) => row.id),
	);
	expect(new Set(ids).size).toBe(501);
	expect(decodeParquet(parquet[0]![1]).rows[0]!.source_store).toBe("DB");
});

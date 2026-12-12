import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { gzipSync } from "node:zlib";
import {
	HISTORY_TABLES,
	type HistoryRead,
} from "@tedix/db/queries/history-export";
import { decodeParquet } from "@tedix/db/utils/parquet";
import {
	type ChunkReceipt,
	exportArchiveLake,
	loadSourceIndex,
	publishSourceIndex,
} from "./archive-lake";
import { exportD1ToLake } from "./archive-lake-export";
import { decodeArchiveRows, sha256 } from "./history-export";

test("archive lake reconciles UTC partitions and publishes receipts only after verified writes", async () => {
	const rows = [
		{
			id: "first",
			__rowid: 42,
			organization_id: "org-a",
			action: "read",
			timestamp: 1767311999.856,
		},
		{
			id: "iso",
			__rowid: 43,
			organization_id: "org-a",
			action: "read",
			timestamp: "2026-01-02T00:59:59.999+01:00",
		},
		{
			id: "bad",
			__rowid: 44,
			organization_id: "org-a",
			action: "read",
			timestamp: "2026-02-30T00:00:00Z",
		},
		{
			id: "last",
			__rowid: 18,
			organization_id: "org-a",
			action: "write",
			timestamp: 1767312000001,
		},
	];
	const input = gzipSync(
		`${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
	);
	const inputSha = sha256(input);
	const key = `d1-archive/v1/audit_events/org-a/2026-01-01/first-last-${inputSha}.ndjson.gz`;
	const stored = new Map<string, Uint8Array>();
	let sourceReads = 0;
	let receiptReads = 0;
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
			if (key.includes("/_sources/")) receiptReads++;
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
	const audit = totals.find(({ table }) => table === "audit_events")!;
	expect(audit).toMatchObject({
		table: "audit_events",
		sourceObjects: 1,
		rejectedRows: 1,
		days: [
			{
				day: "2026-01-01",
				store: "d1-archive",
				archiveRows: 2,
				parquetRows: 2,
			},
			{
				day: "2026-01-02",
				store: "d1-archive",
				archiveRows: 1,
				parquetRows: 1,
			},
		],
	});
	const [reject] = audit.rejects;
	expect(reject).toMatchObject({ rows: 1, sourceKey: key });
	expect(decodeArchiveRows(stored.get(reject!.key)!)).toEqual([rows[2]!]);
	const files = [...stored].filter(([key]) => key.endsWith(".parquet"));
	expect(
		files.map(([, bytes]) =>
			decodeParquet(bytes).rows.map((row) => [row.__rowid, row.timestamp]),
		),
	).toEqual([
		[
			[42, 1767311999],
			[43, 1767311999],
		],
		[[18, 1767312000]],
	]);
	const receiptKey = [...stored.keys()].find((key) => key.endsWith(".json"))!;
	const receipt = await destination.readJson(receiptKey);
	expect(receipt.sourceSha256).toBe(inputSha);
	expect(audit.files).toEqual(
		receipt.partitions.map((part: object) => ({
			...part,
			store: "d1-archive",
		})),
	);
	expect(
		receipt.partitions.map((part: { minRowid: number; maxRowid: number }) => [
			part.minRowid,
			part.maxRowid,
		]),
	).toEqual([
		[42, 43],
		[18, 18],
	]);
	const receipts = new Map<string, ChunkReceipt[]>();
	expect(await exportArchiveLake(source, destination, { receipts })).toEqual(
		totals,
	);
	expect(sourceReads).toBe(2);

	// The next run reuses the published index instead of reading each receipt.
	await publishSourceIndex(
		destination,
		{
			manifestKey: "lake/v1/_runs/2026-01-03/run.json",
			manifestSha256: "0".repeat(64),
			completedAt: "2026-01-03T02:30:00.000Z",
		},
		receipts,
	);
	const previous = await loadSourceIndex(destination, () => {});
	receiptReads = 0;
	expect(await exportArchiveLake(source, destination, { previous })).toEqual(
		totals,
	);
	expect([receiptReads, sourceReads]).toEqual([0, 2]);
});

test("paced D1 export keeps the pause between reads of one database and resumes after a budget stop", async () => {
	let now = 0;
	const pageReads: { binding: string; start: number; end: number }[] = [];
	const store = (binding: string, auditRows: number) => {
		const db = new Database(":memory:");
		for (const spec of HISTORY_TABLES)
			db.exec(
				`CREATE TABLE ${spec.table} (id TEXT, ${spec.owner} TEXT${spec.time ? `, ${spec.time} ${spec.epoch ? "REAL" : "TEXT"}` : ""})`,
			);
		db.exec("CREATE TABLE tedis (id TEXT, organization_id TEXT)");
		const insert = db.query(
			"INSERT INTO audit_events (id, organization_id, timestamp) VALUES (?, 'org-a', 1767312000)",
		);
		for (let i = 0; i < auditRows; i++) insert.run(`a${i}`);
		if (auditRows)
			db.exec(
				"UPDATE audit_events SET timestamp = NULL, organization_id = 'org-b' WHERE id = 'a0'",
			);
		const read: HistoryRead = async (sql, params) => {
			const start = now;
			now += 100;
			if (/limit/i.test(sql)) pageReads.push({ binding, start, end: now });
			return db.query(sql).all(...params) as Record<string, unknown>[];
		};
		return { binding, read };
	};
	const objects = new Map<string, Uint8Array>();
	const bucket = {
		list: async ({ prefix }: { prefix: string }) => ({
			contents: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
		}),
		get: async (key: string) => objects.get(key)!,
		put: async (key: string, bytes: Uint8Array) => {
			now += 300;
			objects.set(key, bytes);
		},
		readJson: async <T>(key: string) => {
			const bytes = objects.get(key);
			return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as T) : null;
		},
	};
	const main = store("DB", 0);
	const logs = [store("LOGS_DB", 1_200), store("LOGS_DB_1", 1_200)];
	const run = (options: { maxPages?: number; timeBudgetMs?: number }) =>
		exportD1ToLake({
			main,
			logs,
			bucket,
			maxPages: options.maxPages ?? 100,
			timeBudgetMs: options.timeBudgetMs,
			clock: () => now,
			sleep: async (ms) => {
				now += ms;
			},
		});
	const audit = (results: Awaited<ReturnType<typeof run>>) =>
		results
			.filter(({ table }) => table === "audit_events")
			.map(({ binding, rows, stoppedBy }) => [binding, rows, stoppedBy]);

	expect(audit(await run({ maxPages: 1 }))).toEqual([
		["LOGS_DB", 500, "page_budget"],
		["LOGS_DB_1", 500, "page_budget"],
	]);
	expect(audit(await run({ timeBudgetMs: 1 }))).toEqual([
		["LOGS_DB", 0, "time_budget"],
		["LOGS_DB_1", 0, "time_budget"],
	]);
	expect(audit(await run({}))).toEqual([
		["LOGS_DB", 700, "done"],
		["LOGS_DB_1", 700, "done"],
	]);
	const emptyArchive = {
		get: bucket.get,
		list: async () => ({ contents: [] }),
	};
	const converted = await exportArchiveLake(emptyArchive, bucket);
	expect(converted.find(({ table }) => table === "audit_events")).toMatchObject(
		{
			rejectedRows: 2,
			rejects: [
				{ rows: 1, store: "LOGS_DB" },
				{ rows: 1, store: "LOGS_DB_1" },
			],
		},
	);
	expect(await exportArchiveLake(emptyArchive, bucket)).toEqual(converted);
	// R2 writes overlap the pause, but reads of one database never come closer.
	for (const binding of ["LOGS_DB", "LOGS_DB_1"]) {
		const reads = pageReads.filter((read) => read.binding === binding);
		for (let i = 1; i < reads.length; i++)
			expect(reads[i]!.start - reads[i - 1]!.end).toBeGreaterThanOrEqual(1000);
	}
});

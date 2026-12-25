import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
} from "./archive-lake-compaction";
import { openTediOrganizations } from "./archive-lake";
import { exportD1ToLake, LOGS_EXPORT_TABLES } from "./archive-lake-export";
import { replayArchiveLake, RETIRED_MAIN_TABLES } from "./archive-lake-replay";
import { decodeArchiveRows, sha256 } from "./history-export";

test.skipIf(!Bun.which("duckdb"))(
	"DuckDB replay verifies Parquet and surfaces failures",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "archive-lake-test-"));
		try {
			const day = "2026-01-03";
			const timestamp = `${day}T02:30:00.000Z`;
			const sourceCommit = "a".repeat(40);
			const manifestKey = `lake/v1/_runs/${day}/0d48794e-c5d3-470b-a420-d6a538f0dea5.json`;
			const common = "'DB' AS source_store, 1 AS __rowid";
			const parquet = async (prefix: string, query: string) => {
				const result = Bun.spawnSync(
					[
						"duckdb",
						"-batch",
						"-bail",
						"-init",
						"/dev/null",
						"-c",
						`COPY (${query}) TO 'fixture.parquet' (FORMAT PARQUET);`,
					],
					{ cwd: root },
				);
				expect(result.exitCode, result.stderr.toString()).toBe(0);
				const bytes = await Bun.file(join(root, "fixture.parquet")).bytes();
				const parquetSha256 = sha256(bytes);
				const key = `${prefix}/${parquetSha256}.parquet`;
				await mkdir(dirname(join(root, key)), { recursive: true });
				await Bun.write(join(root, key), bytes);
				await rm(join(root, "fixture.parquet"));
				return { key, parquetSha256 };
			};
			const costs = await parquet(
				`lake/v1/tedi_call_costs/day=${day}`,
				`SELECT ${common}, 'log' AS gateway_log_id, 'org' AS org_id, 'tedi' AS tedi_id,
				'model' AS model, '${timestamp}' AS snapshot_at,
				1.0 AS estimated_cost_usd, 'ok' AS data_quality`,
			);
			const work = await parquet(
				`lake/v1/work_events/day=${day}`,
				`SELECT ${common}, 'org' AS archive_owner, 'work' AS work_item_id,
				'work.completed' AS event_type, '${timestamp}' AS occurred_at`,
			);
			const snapshot = await parquet(
				"lake/v1/work-completions/postgres",
				`SELECT 'org' AS org_id, 'work' AS work_item_id, '${timestamp}' AS occurred_at`,
			);
			const exports = [
				...LOGS_EXPORT_TABLES.map((table) => ({
					binding: "LOGS_DB",
					table,
					stoppedBy: "done",
				})),
				...RETIRED_MAIN_TABLES.map((table) => ({
					binding: "DB",
					table,
					stoppedBy: "done",
				})),
			];
			const partitions = new Map([
				["tedi_call_costs", costs],
				["work_events", work],
			]);
			const tables = exports.map(({ table }) => {
				const file = partitions.get(table);
				return {
					table,
					sourceObjects: file ? 1 : 0,
					files: file
						? [
								{
									...file,
									day,
									store: "DB",
									archiveRows: 1,
									parquetRows: 1,
									minRowid: 1,
									maxRowid: 1,
								},
							]
						: [],
				};
			});
			const replay = async (
				rows: number,
				corruptKey?: string,
				retiredMain = true,
			) => {
				const bytes = new TextEncoder().encode(
					JSON.stringify({
						sourceCommit,
						startedAt: timestamp,
						completedAt: timestamp,
						tables,
						exports: exports.filter(
							({ binding }) => retiredMain || binding !== "DB",
						),
						workCompletions: { ...snapshot, rows },
					}),
				);
				const reads: string[] = [];
				const receipt = await replayArchiveLake(
					{
						sourceCommit,
						manifestKey,
						manifestSha256: sha256(bytes),
						expectedBindings: retiredMain ? ["DB", "LOGS_DB"] : ["LOGS_DB"],
					},
					(key) => {
						reads.push(key);
						if (key === manifestKey) return new Blob([bytes]);
						return key === corruptKey
							? new Blob(["changed"])
							: Bun.file(join(root, key));
					},
					// One partition per batch, so the report spans several batches.
					{ batchFiles: 1, log: () => {} },
				);
				return { receipt, reads };
			};
			const { receipt, reads } = await replay(1);
			expect(receipt).toMatchObject({
				replay: "passed",
				parquetFilesVerified: 3,
			});
			// Repeated small reads per file made the nightly replay pass 4 hours.
			expect(reads.sort()).toEqual(
				[manifestKey, costs.key, work.key, snapshot.key].sort(),
			);
			// A run after the main D1 database retired still reports its chunks.
			expect((await replay(1, undefined, false)).receipt).toMatchObject({
				replay: "passed",
				parquetFilesVerified: 3,
			});
			await expect(replay(2)).rejects.toThrow(
				"Postgres Work snapshot row count mismatch",
			);
			// The first batch: a later batch passing must not hide it.
			await expect(replay(1, costs.key)).rejects.toThrow(
				"Run Parquet digest mismatch",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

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
	const key = "d1-archive/v1/audit_events/2026-01-01/42-18.ndjson.gz";
	const inputs = new Map<string, Uint8Array>([[key, input]]);
	const stored = new Map<string, Uint8Array>();
	const sourceReads: string[] = [];
	let receiptReads = 0;
	let corrupt = true;
	const source = {
		list: async ({ prefix }: { prefix: string }) => ({
			contents: [...inputs.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
		}),
		get: async (key: string) => {
			sourceReads.push(key);
			return inputs.get(key)!;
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
	expect(
		audit.files.map(({ key, minRowid, maxRowid }) => ({
			partition: dirname(key),
			bounds: [minRowid, maxRowid],
			rows: decodeParquet(stored.get(key)!).rows.map((row) => [
				row.__rowid,
				row.timestamp,
			]),
		})),
	).toEqual([
		{
			partition: "lake/v1/audit_events/day=2026-01-01",
			bounds: [42, 43],
			rows: [
				[42, 1767311999],
				[43, 1767311999],
			],
		},
		{
			partition: "lake/v1/audit_events/day=2026-01-02",
			bounds: [18, 18],
			rows: [[18, 1767312000]],
		},
	]);
	const receiptKey = [...stored.keys()].find((key) => key.endsWith(".json"))!;
	const receipt = await destination.readJson(receiptKey);
	expect(receipt.sourceSha256).toBe(inputSha);
	const receipts = new Map<string, ChunkReceipt[]>();
	const retried = await exportArchiveLake(source, destination, { receipts });
	expect(retried.find(({ table }) => table === "audit_events")).toEqual(audit);
	expect(sourceReads).toEqual([key, key]);

	const run = {
		manifestKey:
			"lake/v1/_runs/2026-01-03/0d48794e-c5d3-470b-a420-d6a538f0dea5.json",
		manifestSha256: "0".repeat(64),
		completedAt: "2026-01-03T02:30:00.000Z",
	};
	await publishSourceIndex(destination, { ...run, replay: "passed" }, receipts);
	const previous = await loadSourceIndex(destination, () => {});

	const newRow = { ...rows[0]!, id: "new", __rowid: 45 };
	const newChunk = gzipSync(`${JSON.stringify(newRow)}\n`);
	const newKey = `d1-archive/v1/audit_events/org-a/2026-01-01/new-new-${sha256(newChunk)}.ndjson.gz`;
	inputs.set(newKey, newChunk);
	receiptReads = 0;
	sourceReads.length = 0;
	const resumed = await exportArchiveLake(source, destination, { previous });
	const resumedAudit = resumed.find(({ table }) => table === "audit_events")!;
	expect(resumedAudit.sourceObjects).toBe(2);
	expect(resumedAudit.rejects).toEqual(audit.rejects);
	expect(resumedAudit.files).toEqual(expect.arrayContaining(audit.files));
	expect(resumedAudit.files).toHaveLength(audit.files.length + 1);
	expect(
		resumedAudit.days.map(({ archiveRows, parquetRows }) => [
			archiveRows,
			parquetRows,
		]),
	).toEqual([
		[3, 3],
		[1, 1],
	]);
	expect(receiptReads).toBe(1);
	expect(sourceReads).toEqual([newKey]);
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
	const logs = [store("LOGS_DB", 1_200), store("LOGS_DB_1", 1_200)];
	const run = (options: { maxPages?: number; timeBudgetMs?: number }) =>
		exportD1ToLake({
			logs,
			tediOrganizations: async () => new Map(),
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
	const convertedAudit = converted.find(
		({ table }) => table === "audit_events",
	)!;
	expect(convertedAudit).toMatchObject({
		rejectedRows: 2,
		rejects: [
			{ rows: 1, store: "LOGS_DB" },
			{ rows: 1, store: "LOGS_DB_1" },
		],
	});
	// Cached paced receipts must still reconcile rowid ranges across both shards.
	const cached = await exportArchiveLake(emptyArchive, bucket);
	expect(cached.find(({ table }) => table === "audit_events")).toEqual(
		convertedAudit,
	);
	// R2 writes overlap the pause, but reads of one database never come closer.
	for (const binding of ["LOGS_DB", "LOGS_DB_1"]) {
		const reads = pageReads.filter((read) => read.binding === binding);
		for (let i = 1; i < reads.length; i++)
			expect(reads[i]!.start - reads[i - 1]!.end).toBeGreaterThanOrEqual(1000);
	}
});

test("usage rows take their organization from Postgres and wait when it cannot be read", async () => {
	const db = new Database(":memory:");
	for (const spec of HISTORY_TABLES)
		db.exec(
			`CREATE TABLE ${spec.table} (id TEXT, ${spec.owner} TEXT${spec.time ? `, ${spec.time} TEXT` : ""})`,
		);
	db.exec(
		"INSERT INTO tedi_usage_events (id, tedi_id, created_at) VALUES ('u1', 'live', '2026-01-02T00:00:00Z'), ('u2', 'deleted', '2026-01-02T00:00:00Z')",
	);
	const objects = new Map<string, Uint8Array>();
	const bucket = {
		get: async (key: string) => objects.get(key)!,
		put: async (key: string, bytes: Uint8Array) => {
			objects.set(key, bytes);
		},
		readJson: async <T>(key: string) => {
			const bytes = objects.get(key);
			return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as T) : null;
		},
	};
	let denied = false;
	const standby: HistoryRead = async (_sql, params) => {
		if (denied) throw new Error("permission denied for view");
		const rows = [{ id: "live", organization_id: "org-a" }];
		return params.length
			? rows.filter(({ id }) => String(params[0]).includes(`"${id}"`))
			: rows;
	};
	const tediOrganizations = await openTediOrganizations(standby);
	const run = () =>
		exportD1ToLake({
			logs: [
				{
					binding: "LOGS_DB",
					read: async (sql, params) =>
						db.query(sql).all(...params) as Record<string, unknown>[],
				},
			],
			tediOrganizations,
			bucket,
			maxPages: 10,
			pauseMs: 0,
		});

	denied = true;
	await expect(openTediOrganizations(standby)).rejects.toThrow(
		"Cannot read tedi organizations from archive_lake.tedi_organizations: permission denied",
	);
	await expect(run()).rejects.toThrow("Cannot read tedi organizations");
	expect([...objects.keys()]).toEqual([]);
	await expect(openTediOrganizations(async () => [])).rejects.toThrow(
		"the view returned no rows",
	);

	denied = false;
	await run();
	const owners = [...objects.keys()]
		.filter((key) => key.includes("/tedi_usage_events/LOGS_DB/"))
		.map((key) => key.split("/")[4]);
	expect(owners.sort()).toEqual(["_unattributed", "org-a"]);
});

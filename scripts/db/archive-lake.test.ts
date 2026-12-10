import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { exportArchiveLake, publishWorkCompletions } from "./archive-lake";
import { exportChunkKey, exportD1ToLake } from "./archive-lake-export";
import { verifyReplayManifest } from "./archive-lake-replay";
import { sha256 } from "./history-export";

test.each([
	[{}, "LAKE_WORK_POSTGRES_READ_URL"],
	[
		{
			LAKE_WORK_POSTGRES_READ_URL: "postgres://unused.invalid/archive",
			LAKE_EXPORT_D1_DATABASES: JSON.stringify({
				DB: "00000000-0000-4000-8000-000000000001",
				LOGS_DB: "00000000-0000-4000-8000-000000000002",
			}),
			LAKE_EXPECTED_D1_BINDINGS: "DB,LOGS_DB,LOGS_DB_2",
		},
		"LAKE_EXPORT_D1_DATABASES must match the approved",
	],
])(
	"nightly entry point rejects incomplete configuration before export: %j",
	(env, error) => {
		const run = Bun.spawnSync(
			[process.execPath, "--no-env-file", `${import.meta.dir}/archive-lake.ts`],
			{
				env: { LAKE_SOURCE_COMMIT: "a".repeat(40), ...env },
			},
		);
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr.toString()).toContain(error);
		expect(run.stdout.toString()).toBe("");
	},
);

test("replay requires release-pinned bytes, all approved exports and exact Parquet paths", () => {
	const sourceCommit = "a".repeat(40);
	const parquetSha256 = "b".repeat(64);
	const day = "2026-01-02";
	const logsTables = ["audit_events", "tedi_call_costs", "tedi_usage_events"];
	const manifest = {
		sourceCommit,
		startedAt: `${day}T02:15:00.000Z`,
		completedAt: `${day}T02:20:00.000Z`,
		tables: [...logsTables, "work_events"].map((table) => ({
			table,
			sourceObjects: 1,
			files: [
				{
					key: `lake/v1/${table}/day=${day}/${parquetSha256}.parquet`,
					parquetSha256,
					day,
					store: "d1-archive",
					archiveRows: 1,
					parquetRows: 1,
					minRowid: 1,
					maxRowid: 1,
				},
			],
		})),
		exports: [
			{ binding: "DB", table: "work_events", stoppedBy: "done" },
			...["LOGS_DB", "LOGS_DB_2"].flatMap((binding) =>
				logsTables.map((table) => ({ binding, table, stoppedBy: "done" })),
			),
		],
		workCompletions: {
			key: `lake/v1/work-completions/postgres/${parquetSha256}.parquet`,
			parquetSha256,
			rows: 0,
		},
	};
	const manifestKey = `lake/v1/_runs/${day}/00000000-0000-4000-8000-000000000001.json`;
	const verify = (value: typeof manifest, override = {}) => {
		const bytes = new TextEncoder().encode(JSON.stringify(value));
		return verifyReplayManifest(
			{
				sourceCommit,
				manifestKey,
				manifestSha256: sha256(bytes),
				expectedBindings: ["DB", "LOGS_DB", "LOGS_DB_2"],
				...override,
			},
			bytes,
		);
	};
	expect(verify(manifest).files.map(({ key }) => key)).toEqual([
		...manifest.tables.flatMap(({ files }) => files.map(({ key }) => key)),
		manifest.workCompletions.key,
	]);
	expect(() => verify(manifest, { manifestSha256: parquetSha256 })).toThrow(
		"SHA-256",
	);
	expect(() => verify(manifest, { sourceCommit: "c".repeat(40) })).toThrow(
		"release commit",
	);
	expect(() =>
		verify({ ...manifest, exports: manifest.exports.slice(0, -1) }),
	).toThrow("Missing paced export");
	manifest.exports[1]!.stoppedBy = "page_budget";
	expect(() => verify(manifest)).toThrow("done");
	manifest.exports[1]!.stoppedBy = "done";
	// A table with no archive or export objects is complete with no files.
	const withUsage = (sourceObjects: number) => ({
		...manifest,
		tables: manifest.tables.map((entry) =>
			entry.table === "tedi_usage_events"
				? { ...entry, sourceObjects, files: [] }
				: entry,
		),
	});
	expect(() => verify(withUsage(0))).not.toThrow();
	expect(() => verify(withUsage(1))).toThrow("source objects");
	manifest.tables[0]!.files[0]!.key = `lake/v1/audit_events/day=${day}/*.parquet`;
	expect(() => verify(manifest)).toThrow(
		"Invalid or repeated Parquet partition key",
	);
});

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
	const audit = totals.find(({ table }) => table === "audit_events")!;
	expect(audit).toMatchObject({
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
		[42, 42],
		[18, 18],
	]);
	expect(await exportArchiveLake(source, destination)).toEqual(totals);
	expect(sourceReads).toBe(2);
});

test.each([
	["retention rowid endpoints", "42-18", "cost-a", false, true, false],
	[
		"unhashed retention rowid key",
		"42-18.ndjson.gz",
		"cost-a",
		false,
		true,
		false,
	],
	[
		"pre-organization retention key",
		"/2026-01-02/42-18.ndjson.gz",
		"cost-a",
		false,
		true,
		false,
	],
	[
		"pre-organization key with a digest",
		"/2026-01-02/42-18-",
		"cost-a",
		false,
		false,
		false,
	],
	[
		"unhashed paced export key",
		"42-18.ndjson.gz",
		"cost-a",
		true,
		false,
		false,
	],
	["reversed rowid endpoints", "18-42", "cost-a", false, false, false],
	["paced export with rowid endpoints", "42-18", "cost-a", true, false, false],
	[
		"retention key over the R2 limit",
		"sha256",
		"x".repeat(1024),
		false,
		true,
		false,
	],
	[
		"digest-only key below the R2 limit",
		"sha256",
		"cost-a",
		false,
		false,
		false,
	],
	[
		"ID-keyed chunk without rowids",
		"cost-a-cost-b",
		"cost-a",
		false,
		true,
		true,
	],
] as const)(
	"archive lake validates %s",
	async (_label, endpoints, id, paced, valid, noRowid) => {
		const owner = "org-fixture";
		const day = "2026-01-02";
		const rows = [
			{ id, __rowid: 42, org_id: owner, created_at: `${day}T08:00:00Z` },
			{
				id: "cost-b",
				__rowid: 18,
				org_id: owner,
				created_at: `${day}T09:00:00Z`,
			},
		].map(({ __rowid, ...row }) => (noRowid ? row : { ...row, __rowid }));
		const input = gzipSync(rows.map((row) => JSON.stringify(row)).join("\n"));
		const prefix = paced
			? "d1-export/v1/tedi_call_costs/LOGS_DB"
			: "d1-archive/v1/tedi_call_costs";
		const key = endpoints.endsWith(".ndjson.gz")
			? `${prefix}${endpoints.startsWith("/") ? "" : `/${owner}/${day}/`}${endpoints}`
			: endpoints.startsWith("/")
				? `${prefix}${endpoints}${sha256(input)}.ndjson.gz`
				: `${prefix}/${owner}/${day}/${endpoints}-${sha256(input)}.ndjson.gz`;
		const list =
			(hasInput: boolean) =>
			async ({ prefix }: { prefix: string }) => ({
				contents: hasInput && key.startsWith(prefix) ? [{ key }] : [],
			});
		const stored = new Map<string, Uint8Array>();
		const result = exportArchiveLake(
			{ list: list(!paced), get: async () => input },
			{
				list: list(paced),
				get: async (name) => (name === key ? input : stored.get(name)!),
				put: async (name, value) => {
					stored.set(name, value);
				},
				readJson: async () => null,
			},
		);
		if (valid) {
			const [costs] = await result;
			expect(costs).toMatchObject({
				table: "tedi_call_costs",
				sourceObjects: 1,
			});
			const file = decodeParquet(stored.get(costs!.files[0]!.key)!);
			expect(file.rows.map((row) => row.id)).toEqual([id, "cost-b"]);
			expect(file.rows.map((row) => row.archive_owner)).toEqual([owner, owner]);
			if (noRowid) {
				expect(file.rows.map((row) => row.__rowid)).toEqual([null, null]);
				expect(costs!.files[0]).toMatchObject({
					minRowid: null,
					maxRowid: null,
				});
			}
		} else {
			await expect(result).rejects.toThrow(
				"Invalid archive chunk key or endpoint IDs",
			);
			expect(stored.size).toBe(0);
		}
	},
);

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
	let interruptCommit = false;
	let activeChunkReads = 0;
	let peakChunkReads = 0;
	const bucket = {
		list: async ({ prefix }: { prefix: string }) => ({
			contents: [...stored.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((key) => ({ key })),
		}),
		get: async (key: string) => {
			if (key.startsWith("d1-export/v1/tedi_usage_events/")) {
				activeChunkReads++;
				peakChunkReads = Math.max(peakChunkReads, activeChunkReads);
				await Promise.resolve();
				activeChunkReads--;
			}
			return stored.get(key)!;
		},
		put: async (key: string, value: Uint8Array) => {
			if (
				interruptCommit &&
				key.endsWith("/DB/work_events.json") &&
				!JSON.parse(new TextDecoder().decode(value)).pending
			)
				throw new Error("interrupted before committing cursor");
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
	interruptCommit = true;
	await expect(run(1)).rejects.toThrow("interrupted before committing cursor");
	interruptCommit = false;
	workEvents.push({ ...workEvents.at(-1)!, __rowid: 502, id: "evt-0502" });
	const second = await run(2);
	expect(second.find((r) => r.table === "work_events")).toMatchObject({
		from: 500,
		rows: 2,
		after: 502,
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
	peakChunkReads = 0;
	const totals = await exportArchiveLake(archive, bucket);
	expect(peakChunkReads).toBe(2);
	expect(totals.find((t) => t.table === "work_events")?.days).toEqual([
		{ day: "2026-11-01", store: "DB", archiveRows: 300, parquetRows: 300 },
		{ day: "2026-11-02", store: "DB", archiveRows: 202, parquetRows: 202 },
	]);
	const parquet = [...stored].filter(
		([key]) =>
			key.startsWith("lake/v1/work_events/") && key.endsWith(".parquet"),
	);
	const ids = parquet.flatMap(([, bytes]) =>
		decodeParquet(bytes).rows.map((row) => row.id),
	);
	expect(ids).toHaveLength(502);
	expect(new Set(ids).size).toBe(502);
	expect(decodeParquet(parquet[0]![1]).rows[0]!.source_store).toBe("DB");

	// Emulate a chunk left by the former retry path alongside cached receipts.
	const overlapping = workEvents.slice(-2);
	const bytes = gzipSync(
		`${overlapping.map((row) => JSON.stringify(row)).join("\n")}\n`,
	);
	const key = exportChunkKey(
		"work_events",
		"DB",
		overlapping[0]!.org_id,
		overlapping,
		sha256(bytes),
	);
	const published = [...stored.keys()].filter((key) =>
		key.endsWith(".parquet"),
	);
	await bucket.put(key, bytes);
	await expect(exportArchiveLake(archive, bucket)).rejects.toThrow(
		"Duplicate paced export rowid for work_events/DB: 501",
	);
	expect([...stored.keys()].filter((key) => key.endsWith(".parquet"))).toEqual(
		published,
	);
});

test("a later Postgres publication preserves the earlier snapshot and digest", async () => {
	const stored = new Map<string, Uint8Array>();
	const bucket = {
		get: async (key: string) => stored.get(key)!,
		put: async (key: string, value: Uint8Array) => {
			stored.set(key, value);
		},
	};
	const completions = [
		{
			org_id: "org-a",
			work_item_id: "after-cutover",
			occurred_at: "2026-11-30T09:00:00.000Z",
		},
	];
	const snapshot = await publishWorkCompletions(completions, bucket);
	const nextCompletions = [
		...completions,
		{ ...completions[0]!, work_item_id: "second-completion" },
	];
	const next = await publishWorkCompletions(nextCompletions, bucket);
	expect(await publishWorkCompletions(nextCompletions, bucket)).toEqual(next);
	expect(next.key).not.toBe(snapshot.key);
	expect(snapshot.rows).toBe(1);
	expect(next.rows).toBe(2);
	for (const [receipt, expected] of [
		[snapshot, completions],
		[next, nextCompletions],
	] as const) {
		const bytes = await bucket.get(receipt.key);
		expect(sha256(bytes)).toBe(receipt.parquetSha256);
		expect(decodeParquet(bytes).rows).toEqual(expected);
	}
});

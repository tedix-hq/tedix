import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { renderLogsDbSchema } from "../../../../packages/db/scripts/logs-db-schema";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { configureLogStore } from "@tedix/db/log-stores";
import { postgresClientView } from "@tedix/db/core-store/client";
import { readAuditEventById } from "../../../../packages/db/src/queries/audit-delivery/read";
import {
	getAuditEventsByResource,
	readAuditDailyExportPage,
	searchAuditEvents,
} from "@tedix/db/queries/audit/search";
import {
	listPgRetentionPartitions,
	parquetColumnsForRetentionTable,
} from "@tedix/db/queries/d1-retention-partitions";
import { getD1RetentionTableSpec } from "@tedix/db/queries/d1-retention-tables";
import { listActiveBillingAgents } from "@tedix/db/queries/billing/active-agents";
import {
	readExternalAgentAttributionById,
	readExternalAgentMcpAttributionBeforeWrite,
} from "../../../../packages/db/src/queries/external-agent-identity/attribution";
import { migratedCoreFixture } from "../../test/core-postgres";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import {
	auditDeliveryOutbox,
	auditMetadataRefs,
	d1RetentionPolicies,
} from "@tedix/db/schema-pg/core";
import {
	getRetentionPartitionSpec,
	retentionPartitionDdlOptions,
	retentionPartitionMonth,
	retentionPartitionOfStatement,
} from "@tedix/db/schema-pg/retention-partitions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { pgTableDdl } from "@tedix/db/test/pg-schema-ddl";
import {
	LOG_ARCHIVE_FORMAT,
	type LogArchivePartition,
} from "@tedix/db/utils/log-archive";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { runD1Retention } from "./d1-retention-archive";
import {
	configureApiLogArchive,
	createR2ParquetLogArchiveSource,
	pgArchiveObjectKey,
	pgArchiveReceiptKey,
} from "./r2-log-archive";

interface StoredObject {
	body: Uint8Array;
	sha256: string;
}

function createMemoryR2() {
	const store = new Map<string, StoredObject>();
	const toR2Object = (key: string, entry: StoredObject) => ({
		key,
		etag: entry.sha256,
		size: entry.body.byteLength,
		checksums: { toJSON: () => ({ sha256: entry.sha256 }) },
		async arrayBuffer() {
			return entry.body.slice().buffer;
		},
		async text() {
			return new TextDecoder().decode(entry.body);
		},
	});
	const get = (key: string) => {
		const entry = store.get(key);
		return entry ? toR2Object(key, entry) : null;
	};
	const bucket = {
		async put(key: string, value: Uint8Array | string) {
			const bytes =
				typeof value === "string"
					? new TextEncoder().encode(value)
					: value.slice();
			const entry: StoredObject = {
				body: bytes,
				sha256: await sha256Hex(bytes),
			};
			store.set(key, entry);
			return toR2Object(key, entry);
		},
		async head(key: string) {
			return get(key);
		},
		async get(key: string, options?: { range: R2Range & { length: number } }) {
			const entry = store.get(key);
			if (!entry || !options) return get(key);
			const { offset = 0, length } = options.range as {
				offset?: number;
				length: number;
			};
			const body = entry.body.slice(offset, offset + length);
			return toR2Object(key, { ...entry, body });
		},
		async delete(key: string) {
			store.delete(key);
		},
		async list({ prefix = "" } = {}) {
			const objects = [...store.entries()]
				.filter(([key]) => key.startsWith(prefix))
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, entry]) => toR2Object(key, entry));
			return { objects, truncated: false, cursor: undefined };
		},
	} as unknown as R2Bucket;
	return { bucket, store };
}

const NOW = new Date("2026-11-28T12:00:00.000Z");

async function archiveRows(
	bucket: R2Bucket,
	table: string,
	ownerId: string,
	month: string,
	id: string,
	rows: Parameters<typeof encodeParquet>[1],
) {
	const objectKey = pgArchiveObjectKey(table, ownerId, month, id);
	const bytes = encodeParquet(
		parquetColumnsForRetentionTable(getD1RetentionTableSpec(table)!),
		rows,
	);
	const identity = {
		table,
		ownerId,
		month,
		objectKey,
		format: LOG_ARCHIVE_FORMAT,
		rowCount: rows.length,
	};
	const verifiedAt = NOW.toISOString();
	const partition: LogArchivePartition = {
		...retentionPartitionMonth(month),
		...identity,
		id,
		createdAt: verifiedAt,
		receipt: {
			...identity,
			id: `receipt-${id}`,
			partitionId: id,
			checksum: `sha256:${await sha256Hex(bytes)}`,
			verifiedAt,
		},
	};
	await bucket.put(objectKey, bytes);
	await bucket.put(
		pgArchiveReceiptKey(table, ownerId, month, id),
		JSON.stringify(partition),
	);
	return objectKey;
}

describe("R2 Parquet archive pagination", () => {
	it.each([
		["asc", ["2026-06-05", "2026-06-06"], ["2026-06-07", "2026-07-05"]],
		["desc", ["2026-08-07", "2026-08-06"], ["2026-08-05", "2026-07-07"]],
	] as const)(
		"only downloads the first Parquet object when it fills a %s page",
		async (order, firstIds, nextIds) => {
			const { bucket } = createMemoryR2();
			const table = "kernel_runtime_events";
			const ownerId = "org-alpha";
			const objectKeys = new Map<string, string>();
			for (const month of ["2026-06", "2026-07", "2026-08"]) {
				const id = `partition-${month}`;
				const rows = ["07", "05", "06"].map((day) => ({
					id: `${month}-${day}`,
					organization_id: ownerId,
					created_at: `${month}-${day}T00:00:00.000Z`,
				}));
				objectKeys.set(
					month,
					await archiveRows(bucket, table, ownerId, month, id, rows),
				);
			}

			const get = vi.spyOn(bucket, "get");
			const parquetGets = () =>
				get.mock.calls
					.map(([key]) => key)
					.filter((key) => key.endsWith(".parquet"));
			const archive = createR2ParquetLogArchiveSource(bucket);
			const request = { table, ownerId, order, limit: 2 };
			const first = await archive.readPage(request);
			expect(first.rows.map(({ id }) => id)).toEqual(firstIds);
			expect(first.hasMore).toBe(true);
			const firstObject = objectKeys.get(firstIds[0].slice(0, 7));
			expect(parquetGets()).toEqual([firstObject]);

			get.mockClear();
			const next = await archive.readPage({
				...request,
				cursor: first.nextCursor,
			});
			expect(next.rows.map(({ id }) => id)).toEqual(nextIds);
			expect(parquetGets()).toEqual([firstObject, objectKeys.get("2026-07")]);
		},
	);
});

const auditSpec = getRetentionPartitionSpec("audit_events")!;
const kernelSpec = getRetentionPartitionSpec("kernel_runtime_events")!;
const cronSpec = getRetentionPartitionSpec("platform_cron_executions")!;
const tiedTimestamp = "2026-06-12T09:00:00.000Z";

/** Convert two sealed logs databases and serve only their archive objects. */
async function archiveSealedSources(
	seed: (sqlite: DatabaseSync, source: string) => void,
) {
	const root = mkdtempSync(join(tmpdir(), "sealed-logs-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const output = join(root, "objects");
	const snapshots = ["source-one", "source-two"].map((source) => {
		const snapshot = join(root, `${source}.sqlite`);
		const sqlite = new DatabaseSync(snapshot);
		try {
			sqlite.exec(renderLogsDbSchema());
			sqlite
				.prepare("INSERT INTO log_partition VALUES (?, 'sealed', ?, ?, ?)")
				.run(source, tiedTimestamp, "2026-11-26T00:00:00.000Z", tiedTimestamp);
			seed(sqlite, source);
		} finally {
			sqlite.close();
		}
		return snapshot;
	});
	const convert = (mode: string) =>
		JSON.parse(
			execFileSync(
				"bun",
				[
					resolve(
						import.meta.dirname,
						"../../../../packages/db/scripts/sealed-log-archive.ts",
					),
					mode,
					output,
					...snapshots,
				],
				{ stdio: "pipe" },
			).toString(),
		);
	convert("build");
	const { bucket, store } = createMemoryR2();
	const keys = readdirSync(output, { recursive: true, encoding: "utf8" });
	for (const key of keys)
		if (key.startsWith("pg-archive/") && /\.(json|keys|parquet)$/.test(key))
			await bucket.put(key, Uint8Array.from(readFileSync(join(output, key))));
	const { db } = await migratedCoreFixture();
	configureLogStore(
		db,
		{},
		[createR2ParquetLogArchiveSource(bucket)],
		postgresClientView(db),
	);
	return {
		db,
		bucket,
		store,
		snapshots,
		output,
		keys,
		verify: () => convert("verify"),
	};
}

it("reads both disconnected sources for exact receipts, billing and paged daily exports", async () => {
	const organizationId = "org-alpha";
	const periodEnd = "2026-06-13T00:00:00.000Z";
	const { db, bucket, store, snapshots, output, keys, verify } =
		await archiveSealedSources((sqlite, source) => {
			const id = source === "source-one" ? "A" : "a";
			sqlite
				.prepare("INSERT INTO audit_metadata_refs VALUES (?, 'ref', 'app', ?)")
				.run(organizationId, source);
			sqlite
				.prepare(
					"INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, timestamp, metadata) VALUES (?, ?, ?, 'user', 'read', 'item', ?, ?)",
				)
				.run(
					id,
					organizationId,
					id,
					Date.parse(tiedTimestamp) / 1000,
					JSON.stringify({
						_r: { a: "ref" },
						subjectIsActor: true,
						traceId: source,
					}),
				);
			const receipt = sqlite.prepare(
				"INSERT INTO external_agent_attributions (id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at) VALUES (?, ?, ?, ?, 'mcp_execution', ?, 'executor', ?)",
			);
			receipt.run(
				id,
				organizationId,
				id,
				`session-${id}`,
				`target-${id}`,
				tiedTimestamp,
			);
			receipt.run(
				`${id}-end`,
				organizationId,
				id,
				`session-${id}`,
				`end-${id}`,
				periodEnd,
			);
		});
	expect(verify().objects).toBe(14);
	for (const extension of [".parquet", ".keys", ".catalog.json"]) {
		const file = join(
			output,
			keys.find((key) => key.endsWith(extension))!,
		);
		const intact = readFileSync(file);
		writeFileSync(file, "corrupt");
		expect(verify).toThrow();
		writeFileSync(file, intact);
	}
	for (const id of ["A", "a"]) {
		const key = {
			organizationId,
			targetType: "mcp_execution",
			targetId: `target-${id}`,
			role: "executor",
			principalId: id,
		} as const;
		expect(
			await readExternalAgentAttributionById(db, organizationId, id),
		).toMatchObject({ id, metadata: {} });
		expect(
			await readExternalAgentMcpAttributionBeforeWrite(db, key, tiedTimestamp),
		).toMatchObject({ principalId: id, targetId: key.targetId });
		expect(
			await readExternalAgentAttributionById(db, "org-beta", id),
		).toBeUndefined();
	}
	const agents = await listActiveBillingAgents(db, {
		organizationId,
		periodStart: tiedTimestamp,
		periodEnd,
	});
	expect(
		agents.map(({ id, lastActivityAt }) => [id, lastActivityAt]).sort(),
	).toEqual([
		["A", tiedTimestamp],
		["a", tiedTimestamp],
	]);
	const request = {
		organizationId,
		startDate: tiedTimestamp,
		endDate: periodEnd,
		limit: 1,
	};
	const first = await readAuditDailyExportPage(db, request);
	expect((await searchAuditEvents(db, request)).total).toBe(2);
	expect(
		(await searchAuditEvents(db, { ...request, actorId: "A" })).data,
	).toMatchObject([
		{
			id: "A",
			traceId: "source-one",
			metadata: { appId: "source-one", subjectUserId: "A" },
		},
	]);
	expect(first[0]).toMatchObject({
		traceId: "source-two",
		metadata: { appId: "source-two", subjectUserId: "a" },
	});
	expect(first.map((row) => row.id)).toEqual(["a"]);
	expect(
		(
			await readAuditDailyExportPage(db, {
				...request,
				cursor: { timestamp: tiedTimestamp, id: "a" },
			})
		).map((row) => row.id),
	).toEqual(["A"]);

	// While a source is still bound, its uploaded archive must neither count its
	// rows again nor fail its reads.
	const sqlite = new DatabaseSync(snapshots[0]!, { readOnly: true });
	onTestFinished(() => sqlite.close());
	const env = { LOGS_DB_1: createD1Facade(sqlite), TEDI_R2_BUCKET: bucket };
	configureLogStore(db, env, [], postgresClientView(db));
	configureApiLogArchive(db, env as unknown as CloudflareEnv);
	const damageCatalog = (source: string) =>
		bucket.put(
			[...store.keys()].find(
				(key) =>
					key.includes("/audit_events/") &&
					key.endsWith(`${source}.catalog.json`),
			)!,
			"damaged",
		);
	await damageCatalog("source-one");
	const overlapping = await searchAuditEvents(db, { ...request, limit: 10 });
	expect(overlapping.total).toBe(2);
	expect(overlapping.data.map(({ id }) => id).sort()).toEqual(["A", "a"]);
	await damageCatalog("source-two");
	await expect(searchAuditEvents(db, request)).rejects.toThrow();
});

it("opens only the chunks a page, filter, range or exact ID needs", async () => {
	const organizationId = "org-alpha";
	// Three chunks per source and month, with the two sources' times interleaved.
	const { db, bucket, store, snapshots } = await archiveSealedSources(
		(sqlite, source) => {
			const shift = source === "source-one" ? 0 : 1;
			for (const month of ["2026-08", "2026-09"])
				sqlite.exec(`
					WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 10999)
					INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, timestamp)
					SELECT '${source}-${month}-' || printf('%05d', i), '${organizationId}',
						'actor-' || (i % 3), CASE i % 2 WHEN 0 THEN 'user' ELSE 'tedi' END,
						CASE WHEN i % 5 = 0 THEN 'tool.error' ELSE 'tool.execute' END, 'app',
						CASE WHEN i BETWEEN 700 AND 702 THEN 'rare' WHEN i % 7 = 0 THEN NULL ELSE 'app-' || (i % 4) END,
						unixepoch('${month}-01') + i * 60 + ${shift} FROM n`);
			sqlite.exec(`
				WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 10999)
				INSERT INTO external_agent_attributions (id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at)
				SELECT '${source}-' || i, '${organizationId}', CASE i WHEN 3 THEN '${source}' ELSE 'agent' END, 'session',
					'mcp_execution', '${source}-target-' || i, 'executor',
					strftime('%Y-%m-%dT%H:%M:%fZ', unixepoch('2026-09-01') + i * 60, 'unixepoch') FROM n`);
		},
	);
	const get = vi.spyOn(bucket, "get");
	const opened = () => {
		const count = get.mock.calls.filter(([key]) =>
			key.endsWith(".parquet"),
		).length;
		get.mockClear();
		return count;
	};
	const sources = snapshots.map(
		(snapshot) => new DatabaseSync(snapshot, { readOnly: true }),
	);
	onTestFinished(() => sources.forEach((sqlite) => sqlite.close()));
	const original = (where: string) =>
		sources
			.flatMap(
				(sqlite) =>
					sqlite
						.prepare(`SELECT id, timestamp FROM audit_events WHERE ${where}`)
						.all() as { id: string; timestamp: number }[],
			)
			.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
			.map(({ id }) => id);
	const day = (date: string) => Date.parse(date) / 1000;

	// `reads` bounds the 12 archived audit chunks a query may open.
	for (const { filters, where, reads } of [
		{ filters: {}, where: "1", reads: 2 },
		{
			filters: { actorId: "actor-1", action: "tool.error" },
			where: "actor_id = 'actor-1' AND action = 'tool.error'",
			reads: 2,
		},
		{
			filters: { actorType: "tedi", resourceType: "app" } as const,
			where: "actor_type = 'tedi' AND resource_type = 'app'",
			reads: 2,
		},
		{
			filters: { resourceId: "rare" },
			where: "resource_id = 'rare'",
			reads: 4,
		},
		{ filters: { action: "absent" }, where: "0", reads: 0 },
		{
			// One partly covered chunk per source at each end of the range.
			filters: {
				startDate: "2026-08-02T00:00:00.000Z",
				endDate: "2026-09-01T00:00:00.000Z",
			},
			where: `timestamp BETWEEN ${day("2026-08-02")} AND ${day("2026-09-01")}`,
			reads: 6,
		},
		{
			// The next day's first row is one millisecond past the end.
			filters: { endDate: "2026-08-04T23:59:59.999Z" },
			where: `timestamp < ${day("2026-08-05")}`,
			reads: 4,
		},
	]) {
		const expected = original(where);
		get.mockClear();
		const page = await searchAuditEvents(db, {
			organizationId,
			...filters,
			limit: 50,
			offset: 3,
		});
		expect(page.total, where).toBe(expected.length);
		expect(
			page.data.map(({ id }) => id),
			where,
		).toEqual(expected.slice(3, 53));
		expect(opened(), where).toBeLessThanOrEqual(reads);
	}

	const all = original("1");
	const middle = all[30_000]!;
	const row = (await readAuditEventById(db, organizationId, middle))!;
	expect(row.id).toBe(middle);
	expect(opened()).toBe(1);
	const next = await searchAuditEvents(db, {
		organizationId,
		limit: 50,
		cursor: { timestamp: row.timestamp.toISOString(), id: row.id },
	});
	expect(next.data.map(({ id }) => id)).toEqual(all.slice(30_001, 30_051));
	expect(next.total).toBe(all.length);
	expect(opened()).toBeLessThanOrEqual(4);

	expect(
		(
			await getAuditEventsByResource(db, organizationId, "app", "rare", 100, [
				"tool.error",
			])
		).map(({ id }) => id),
	).toEqual(original("resource_id = 'rare' AND action = 'tool.error'"));
	expect(opened()).toBeLessThanOrEqual(4);
	expect(
		await readAuditEventById(db, organizationId, "absent"),
	).toBeUndefined();
	expect(opened()).toBe(0);

	expect(
		await readExternalAgentMcpAttributionBeforeWrite(
			db,
			{
				organizationId,
				targetType: "mcp_execution",
				targetId: "source-two-target-7",
				role: "executor",
				principalId: "agent",
			},
			"2026-09-01T00:07:00.000Z",
		),
	).toMatchObject({ id: "source-two-7" });
	expect(opened()).toBe(1);
	expect(
		(
			await listActiveBillingAgents(db, {
				organizationId,
				periodStart: "2026-09-01T00:00:00.000Z",
				periodEnd: "2026-10-01T00:00:00.000Z",
			})
		)
			.map(({ id, lastActivityAt }) => [id, lastActivityAt])
			.sort(),
	).toEqual([
		["agent", "2026-09-08T15:19:00.000Z"],
		["source-one", "2026-09-01T00:03:00.000Z"],
		["source-two", "2026-09-01T00:03:00.000Z"],
	]);
	// Two chunks for the busy agent, then the two that hold the single rows.
	expect(opened()).toBeLessThanOrEqual(5);

	// Losing or altering any published object fails each read that needs it,
	// also when only the chunk's catalog count would have entered the answer.
	const august = {
		organizationId,
		startDate: "2026-08-01T00:00:00.000Z",
		endDate: "2026-08-31T23:59:59.000Z",
		limit: 5,
	};
	const september = {
		...august,
		startDate: "2026-09-01T00:00:00.000Z",
		endDate: "2026-09-30T23:59:59.000Z",
	};
	const chunk = [...store.keys()].find(
		(key) =>
			key.includes("/audit_events/") && key.endsWith("2026-08-0.parquet"),
	)!;
	const catalog = [...store.keys()].find(
		(key) => key.includes("/2026-08/") && key.endsWith(".catalog.json"),
	)!;
	const oldest = original("1").at(-1)!;
	for (const key of [chunk, catalog]) {
		const intact = store.get(key)!;
		const damages: (() => unknown)[] = [
			() => bucket.put(key, "damaged"),
			...(key === chunk
				? [() => store.delete(key)]
				: [
						() =>
							bucket.put(
								key,
								new TextDecoder()
									.decode(intact.body)
									.replace(/"verifiedAt":"[^"]*"/, '"verifiedAt":""'),
							),
					]),
		];
		for (const damage of damages) {
			await damage();
			await expect(
				readAuditDailyExportPage(db, {
					...august,
					cursor: { timestamp: "2026-08-01T00:01:01.000Z", id: "~" },
				}),
			).rejects.toThrow();
			await expect(
				readAuditEventById(db, organizationId, oldest),
			).rejects.toThrow();
			expect((await searchAuditEvents(db, september)).total).toBe(22_000);
			store.set(key, intact);
		}
	}
	store.delete(chunk);
	// The first page never opens the lost chunk, but its total includes it.
	await expect(searchAuditEvents(db, august)).rejects.toThrow(
		`Log archive object is missing: ${chunk}`,
	);
	expect(await readAuditDailyExportPage(db, august)).toHaveLength(5);

	// A damaged ID index fails the lookup instead of reporting the row absent.
	const { objects } = await bucket.list();
	for (const { key } of objects)
		if (key.endsWith(".keys")) await bucket.put(key, "damaged");
	await expect(readAuditEventById(db, organizationId, middle)).rejects.toThrow(
		"Log archive keys do not match",
	);
}, 60_000);

async function createRetentionFixture() {
	const pg = await createPGliteFacade();
	onTestFinished(() => pg.close());
	const { bucket, store } = createMemoryR2();
	await pg.engine.exec(`
		CREATE TABLE organizations (id text PRIMARY KEY);
		CREATE TABLE tedis (id text PRIMARY KEY, organization_id text NOT NULL);
		CREATE TABLE apps (id text PRIMARY KEY);
		CREATE TABLE items (id text PRIMARY KEY);
		INSERT INTO organizations (id) VALUES ('org-alpha'), ('org-beta');
	`);
	for (const table of [
		d1RetentionPolicies,
		auditDeliveryOutbox,
		auditMetadataRefs,
	]) {
		for (const ddl of pgTableDdl(table)) await pg.engine.exec(ddl);
	}
	for (const spec of [auditSpec, kernelSpec, cronSpec]) {
		for (const ddl of pgTableDdl(
			spec.table,
			retentionPartitionDdlOptions(spec),
		))
			await pg.engine.exec(ddl);
		await pg.engine.exec(retentionPartitionOfStatement(spec, "2026-06"));
		await pg.engine.exec(retentionPartitionOfStatement(spec, "2026-11"));
	}

	await pg.engine.exec(`
		INSERT INTO d1_retention_policies (table_name, mode, keep_days, max_rows_per_run)
		VALUES
			('audit_events', 'move_to_logs_db', 90, 5000),
			('kernel_runtime_events', 'move_to_logs_db', 14, 5000),
			('platform_cron_executions', 'move_to_logs_db', 90, 5000);

		INSERT INTO audit_metadata_refs (organization_id, ref, kind, value)
		VALUES ('org-alpha', 'a1', 'app', 'app-expanded-1');

		INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, timestamp)
		VALUES
			('audit-old-alpha', 'org-alpha', 'user-1', 'user', 'work.update', 'work_item', 'wi-1', '{"_r":{"a":"a1"},"note":"archived"}'::jsonb, '2026-06-15T10:00:00Z'),
			('audit-old-beta', 'org-beta', 'user-2', 'user', 'work.update', 'work_item', 'wi-2', '{"note":"beta"}'::jsonb, '2026-06-16T10:00:00Z'),
			('audit-live-alpha', 'org-alpha', 'user-1', 'user', 'work.update', 'work_item', 'wi-1', '{"note":"live"}'::jsonb, '2026-11-20T10:00:00Z');

		INSERT INTO kernel_runtime_events (id, organization_id, conversation_id, kind, created_at)
		VALUES
			('msg-A', 'org-alpha', 'conv-tied', 'message.received', '${tiedTimestamp}'),
			('msg-a', 'org-alpha', 'conv-tied', 'message.received', '${tiedTimestamp}'),
			('msg-z', 'org-alpha', 'conv-tied', 'message.received', '${tiedTimestamp}');

		INSERT INTO platform_cron_executions (id, schedule_id, cron, status, scheduled_at, started_at)
		VALUES
			('cron-old-running', 'sched-1', '* * * * *', 'running', '2026-06-05T00:00:00.000Z', '2026-06-05T00:00:01.000Z');
	`);

	const run = () =>
		runD1Retention({ db: pg.db, bucket, now: NOW, pagePauseMs: 0 });
	return { pg, bucket, store, run };
}

describe("Postgres retention to R2", () => {
	it("drops archived partitions, keeps guarded rows, and fails reads of altered or lost archives", async () => {
		const { pg, bucket, store, run } = await createRetentionFixture();
		await run();

		expect(
			(await listPgRetentionPartitions(pg.db, auditSpec)).map(
				({ month }) => month,
			),
		).toEqual(["2026-11", "2026-12", "2027-01"]);
		expect(
			(await listPgRetentionPartitions(pg.db, kernelSpec)).map(
				({ month }) => month,
			),
		).not.toContain("2026-06");
		expect(
			(await listPgRetentionPartitions(pg.db, cronSpec)).map(
				({ month }) => month,
			),
		).toContain("2026-06");

		const archivePrefix =
			"pg-archive/v1/audit_events/org-alpha/2026-06/audit_events_2026_06";
		const parquetKey = `${archivePrefix}.parquet`;
		expect(store.has(`${archivePrefix}.receipt.json`)).toBe(true);
		const { columns, rows } = decodeParquet(store.get(parquetKey)!.body);

		const archive = createR2ParquetLogArchiveSource(bucket);
		configureLogStore(pg.db, {}, [archive], postgresClientView(pg.db));
		const tiedPage = {
			organizationId: "org-alpha",
			conversationId: "conv-tied",
			order: "desc" as const,
			limit: 2,
		};
		const first = await listKernelRuntimeEvents(pg.db, tiedPage);
		expect(first.map(({ id }) => id)).toEqual(["msg-z", "msg-a"]);
		const next = await listKernelRuntimeEvents(pg.db, {
			...tiedPage,
			createdBefore: tiedTimestamp,
			createdBeforeId: first.at(-1)!.id,
		});
		expect(next.map(({ id }) => id)).toEqual(["msg-A"]);

		const readAudit = (organizationId: string) =>
			searchAuditEvents(pg.db, { organizationId, limit: 10 });
		const alpha = await readAudit("org-alpha");
		expect(alpha.data.map(({ id }) => id)).toEqual([
			"audit-live-alpha",
			"audit-old-alpha",
		]);
		expect(alpha.data[1]!.metadata).toEqual({
			appId: "app-expanded-1",
			note: "archived",
		});
		expect((await readAudit("org-beta")).data.map(({ id }) => id)).toEqual([
			"audit-old-beta",
		]);

		// Replace the object with readable Parquet while leaving its receipt intact.
		await bucket.put(
			parquetKey,
			encodeParquet(columns, rows, { replaced: "true" }),
		);
		await expect(readAudit("org-alpha")).rejects.toThrow(
			`Log archive object does not match its checksum: ${parquetKey}`,
		);
		store.delete(parquetKey);
		await expect(readAudit("org-alpha")).rejects.toThrow(
			`Log archive object is missing: ${parquetKey}`,
		);
		expect((await readAudit("org-beta")).total).toBe(1);
	});

	it.each([
		[
			"the row cap is exceeded",
			{
				stoppedBy: "row_cap",
				problem: "partition_exceeds_remaining_row_budget",
			},
			"UPDATE d1_retention_policies SET max_rows_per_run = 1 WHERE table_name = 'audit_events'",
		],
		[
			"the byte cap is exceeded",
			{
				stoppedBy: "skipped",
				problem: "partition_exceeds_archive_byte_budget",
			},
			"UPDATE audit_events_2026_06 SET metadata = jsonb_build_object('body', repeat('a', 8500000)) WHERE id = 'audit-old-beta'",
		],
		[
			"R2 rejects the write",
			{ stoppedBy: "error", error: "simulated R2 write failure" },
			null,
		],
	])(
		"keeps the expired rows without publishing an archive when %s",
		async (_reason, expectedStop, sql) => {
			const { pg, bucket, store, run } = await createRetentionFixture();
			if (sql) await pg.engine.exec(sql);
			else
				vi.spyOn(bucket, "put").mockRejectedValue(
					new Error("simulated R2 write failure"),
				);

			const { tables } = await run();
			expect(
				tables.find(({ tableName }) => tableName === "audit_events"),
			).toMatchObject(expectedStop);

			expect(
				[...store.keys()].filter((key) =>
					key.startsWith("pg-archive/v1/audit_events/"),
				),
			).toEqual([]);
			const { rows } = await pg.engine.query(
				"SELECT id FROM audit_events WHERE timestamp < '2026-07-01' ORDER BY id",
			);
			expect(rows).toEqual([
				{ id: "audit-old-alpha" },
				{ id: "audit-old-beta" },
			]);
		},
	);
});

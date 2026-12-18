import { describe, expect, it, vi } from "vite-plus/test";
import { configureLogStore } from "@tedix/db/client";
import { postgresClientView } from "@tedix/db/core-store/client";
import { searchAuditEvents } from "@tedix/db/queries/audit";
import { listPgRetentionPartitions } from "@tedix/db/queries/d1-retention-partitions";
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
	PG_ARCHIVE_PREFIX,
	createR2ParquetLogArchiveSource,
	pgArchiveObjectKey,
	pgArchiveReceiptKey,
} from "./r2-log-archive";

interface StoredObject {
	body: Uint8Array;
	sha256: string;
	customMetadata?: Record<string, string>;
}

function createMemoryR2(options?: { failPut?: boolean }) {
	const store = new Map<string, StoredObject>();
	const toR2Object = (key: string, entry: StoredObject) => ({
		key,
		size: entry.body.byteLength,
		checksums: { toJSON: () => ({ sha256: entry.sha256 }) },
		customMetadata: entry.customMetadata,
		async arrayBuffer() {
			return entry.body.buffer.slice(
				entry.body.byteOffset,
				entry.body.byteOffset + entry.body.byteLength,
			);
		},
		async text() {
			return new TextDecoder().decode(entry.body);
		},
	});
	const bucket = {
		async put(
			key: string,
			value: Uint8Array | ArrayBuffer | string,
			putOptions?: { customMetadata?: Record<string, string> },
		) {
			if (options?.failPut) throw new Error("simulated R2 write failure");
			const bytes =
				typeof value === "string"
					? new TextEncoder().encode(value)
					: value instanceof Uint8Array
						? new Uint8Array(value)
						: new Uint8Array(value);
			const entry: StoredObject = {
				body: bytes,
				sha256: await sha256Hex(bytes),
				customMetadata: putOptions?.customMetadata,
			};
			store.set(key, entry);
			return toR2Object(key, entry);
		},
		async head(key: string) {
			const entry = store.get(key);
			return entry ? toR2Object(key, entry) : null;
		},
		async get(key: string) {
			const entry = store.get(key);
			return entry ? toR2Object(key, entry) : null;
		},
		async list(params?: { prefix?: string; cursor?: string }) {
			const prefix = params?.prefix ?? "";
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
				const { from, to } = retentionPartitionMonth(month);
				const id = `partition-${month}`;
				const objectKey = pgArchiveObjectKey(table, ownerId, month, id);
				objectKeys.set(month, objectKey);
				const rows = ["07", "05", "06"].map((day) => ({
					id: `${month}-${day}`,
					created_at: `${month}-${day}T00:00:00.000Z`,
				}));
				const bytes = encodeParquet(
					[
						{ name: "id", type: "string" },
						{ name: "created_at", type: "string" },
					],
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
					...identity,
					id,
					from,
					to,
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
			expect(first.nextCursor).toBeDefined();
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

async function createPartitionedPgFixture() {
	const pg = await createPGliteFacade();
	await pg.engine.exec(`
		CREATE TABLE organizations (id text PRIMARY KEY);
		CREATE TABLE tedis (id text PRIMARY KEY, organization_id text NOT NULL);
		CREATE TABLE apps (id text PRIMARY KEY);
		CREATE TABLE items (id text PRIMARY KEY);
		INSERT INTO organizations (id) VALUES ('org-alpha'), ('org-beta');
		INSERT INTO tedis (id, organization_id) VALUES ('tedi-1', 'org-alpha');
	`);
	for (const table of [
		d1RetentionPolicies,
		auditDeliveryOutbox,
		auditMetadataRefs,
	]) {
		for (const ddl of pgTableDdl(table)) await pg.engine.exec(ddl);
	}
	const auditSpec = getRetentionPartitionSpec("audit_events")!;
	const tediRtSpec = getRetentionPartitionSpec("tedi_runtime_events")!;
	const kernelRtSpec = getRetentionPartitionSpec("kernel_runtime_events")!;
	const cronSpec = getRetentionPartitionSpec("platform_cron_executions")!;

	for (const spec of [auditSpec, tediRtSpec, kernelRtSpec, cronSpec]) {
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
			('tedi_runtime_events', 'move_to_logs_db', 14, 5000),
			('kernel_runtime_events', 'move_to_logs_db', 14, 5000),
			('platform_cron_executions', 'move_to_logs_db', 90, 5000);

		INSERT INTO audit_metadata_refs (organization_id, ref, kind, value)
		VALUES ('org-alpha', 'a1', 'app', 'app-expanded-1');

		INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, timestamp)
		VALUES
			('audit-old-alpha', 'org-alpha', 'user-1', 'user', 'work.update', 'work_item', 'wi-1', '{"_r":{"a":"a1"},"note":"archived"}'::jsonb, '2026-06-15T10:00:00Z'),
			('audit-old-beta', 'org-beta', 'user-2', 'user', 'work.update', 'work_item', 'wi-2', '{"note":"beta"}'::jsonb, '2026-06-16T10:00:00Z'),
			('audit-live-alpha', 'org-alpha', 'user-1', 'user', 'work.update', 'work_item', 'wi-1', '{"note":"live"}'::jsonb, '2026-11-20T10:00:00Z');

		INSERT INTO tedi_runtime_events (id, organization_id, tedi_id, conversation_id, kind, runtime_backend, payload, created_at)
		VALUES
			('rt-old-1', 'org-alpha', 'tedi-1', 'conv-1', 'message', 'cf', '{"text":"old runtime"}'::jsonb, '2026-06-10T08:00:00.000Z'),
			('rt-live-1', 'org-alpha', 'tedi-1', 'conv-1', 'message', 'cf', '{"text":"live runtime"}'::jsonb, '2026-11-20T08:00:00.000Z');

		INSERT INTO kernel_runtime_events (id, organization_id, conversation_id, kind, sequence, delta, payload, created_at)
		VALUES
			('krt-old-1', 'org-alpha', 'conv-k1', 'message', 5, 'archived needle phrase', '{"content":"archived needle phrase"}'::jsonb, '2026-06-12T09:00:00.000Z'),
			('krt-live-1', 'org-alpha', 'conv-k1', 'message', 6, 'live needle phrase', '{"content":"live needle phrase"}'::jsonb, '2026-11-21T09:00:00.000Z');

		INSERT INTO platform_cron_executions (id, schedule_id, cron, status, scheduled_at, started_at)
		VALUES
			('cron-old-running', 'sched-1', '* * * * *', 'running', '2026-06-05T00:00:00.000Z', '2026-06-05T00:00:01.000Z');
	`);

	return { pg, auditSpec, tediRtSpec, kernelRtSpec, cronSpec };
}

describe("Postgres monthly partition retention + R2 Parquet archive & merged readers", () => {
	it("exports expired partitions to tenant-scoped Parquet, drops them, preserves guarded partitions, and merges Postgres + R2 readers", async () => {
		const { pg, auditSpec, tediRtSpec, kernelRtSpec, cronSpec } =
			await createPartitionedPgFixture();
		const { bucket, store } = createMemoryR2();
		try {
			const createdAt = "2026-06-12T09:00:00.000Z";
			await pg.engine.exec(`
				INSERT INTO kernel_runtime_events (id, organization_id, conversation_id, kind, created_at)
				VALUES ('msg-A', 'org-alpha', 'conv-tied', 'message.received', '${createdAt}'),
					('msg-a', 'org-alpha', 'conv-tied', 'message.received', '${createdAt}'),
					('msg-z', 'org-alpha', 'conv-tied', 'message.received', '${createdAt}');
			`);
			const tiedPage = {
				organizationId: "org-alpha",
				conversationId: "conv-tied",
				order: "desc" as const,
				limit: 2,
			};
			const nextTiedPage = {
				...tiedPage,
				createdBefore: createdAt,
				createdBeforeId: "msg-a",
			};
			expect(
				(await listKernelRuntimeEvents(pg.db, tiedPage)).map(({ id }) => id),
			).toEqual(["msg-z", "msg-a"]);
			expect(
				(await listKernelRuntimeEvents(pg.db, nextTiedPage)).map(
					({ id }) => id,
				),
			).toEqual(["msg-A"]);

			const run = await runD1Retention({
				db: pg.db,
				bucket,
				now: NOW,
				pagePauseMs: 0,
			});

			const byTable = new Map(run.tables.map((t) => [t.tableName, t]));
			expect(byTable.get("audit_events")?.droppedPartitions).toEqual([
				"audit_events_2026_06",
			]);
			expect(byTable.get("audit_events")?.archivedRows).toBe(2);
			expect(byTable.get("audit_events")?.objects).toBe(2); // org-alpha + org-beta
			expect(byTable.get("tedi_runtime_events")?.droppedPartitions).toEqual([
				"tedi_runtime_events_2026_06",
			]);
			expect(byTable.get("kernel_runtime_events")?.droppedPartitions).toEqual([
				"kernel_runtime_events_2026_06",
			]);
			// Cron partition holds a running row, so it must NOT be dropped!
			expect(
				byTable.get("platform_cron_executions")?.droppedPartitions,
			).toBeUndefined();
			expect(byTable.get("platform_cron_executions")?.referencedRows).toBe(1);

			// Verify expired partitions are gone and upcoming partitions (2026-12, 2027-01) were created
			expect(
				(await listPgRetentionPartitions(pg.db, auditSpec)).map((p) => p.name),
			).toEqual([
				"audit_events_2026_11",
				"audit_events_2026_12",
				"audit_events_2027_01",
			]);
			expect(
				(await listPgRetentionPartitions(pg.db, tediRtSpec)).map((p) => p.name),
			).toEqual([
				"tedi_runtime_events_2026_11",
				"tedi_runtime_events_2026_12",
				"tedi_runtime_events_2027_01",
			]);
			expect(
				(await listPgRetentionPartitions(pg.db, kernelRtSpec)).map(
					(p) => p.name,
				),
			).toEqual([
				"kernel_runtime_events_2026_11",
				"kernel_runtime_events_2026_12",
				"kernel_runtime_events_2027_01",
			]);
			expect(
				(await listPgRetentionPartitions(pg.db, cronSpec)).map((p) => p.name),
			).toContain("platform_cron_executions_2026_06");

			// Verify real PAR1 Parquet bytes and expanded audit metadata ref in R2
			const alphaParquetKey = `${PG_ARCHIVE_PREFIX}audit_events/org-alpha/2026-06/audit_events_2026_06.parquet`;
			const alphaParquet = store.get(alphaParquetKey);
			expect(alphaParquet).toBeDefined();
			expect(new TextDecoder().decode(alphaParquet!.body.subarray(0, 4))).toBe(
				"PAR1",
			);
			const decodedAlpha = decodeParquet(alphaParquet!.body);
			expect(decodedAlpha.rows).toHaveLength(1);
			expect(JSON.parse(String(decodedAlpha.rows[0]!.metadata))).toEqual({
				appId: "app-expanded-1",
				note: "archived",
			});

			// Configure R2 Parquet archive source on Postgres client and verify merged readers!
			const archiveSource = createR2ParquetLogArchiveSource(bucket);
			configureLogStore(pg.db, {}, [archiveSource], postgresClientView(pg.db));
			expect(
				(await listKernelRuntimeEvents(pg.db, tiedPage)).map(({ id }) => id),
			).toEqual(["msg-z", "msg-a"]);
			expect(
				(await listKernelRuntimeEvents(pg.db, nextTiedPage)).map(
					({ id }) => id,
				),
			).toEqual(["msg-A"]);

			// 1. Audit search merges live Postgres + dropped R2 Parquet, tenant-scoped
			const auditSearch = await searchAuditEvents(pg.db, {
				organizationId: "org-alpha",
				limit: 10,
			});
			expect(auditSearch.data.map((r) => r.id)).toEqual([
				"audit-live-alpha",
				"audit-old-alpha",
			]);
			expect(auditSearch.data[1]!.metadata).toEqual({
				appId: "app-expanded-1",
				note: "archived",
			});
			// Cross-tenant isolation: org-beta only sees its own archived row
			const betaSearch = await searchAuditEvents(pg.db, {
				organizationId: "org-beta",
				limit: 10,
			});
			expect(betaSearch.data.map((r) => r.id)).toEqual(["audit-old-beta"]);

			// Tampered Parquet bytes in R2 are rejected by checksum check
			alphaParquet!.body[alphaParquet!.body.byteLength - 1] ^= 0xff;
			const afterTamper = await searchAuditEvents(pg.db, {
				organizationId: "org-alpha",
				limit: 10,
			});
			expect(afterTamper.data.map((r) => r.id)).toEqual(["audit-live-alpha"]);
		} finally {
			await pg.close();
		}
	});

	it.each([
		["row_cap", "partition_exceeds_remaining_row_budget"],
		["skipped", "partition_exceeds_archive_byte_budget"],
	])(
		"keeps the partition and skips receipts when the export stops with %s",
		async (stoppedBy, problem) => {
			const { pg, auditSpec } = await createPartitionedPgFixture();
			const { bucket, store } = createMemoryR2();
			try {
				if (stoppedBy === "row_cap") {
					await pg.engine.exec(
						"UPDATE d1_retention_policies SET max_rows_per_run = 1 WHERE table_name = 'audit_events'",
					);
				} else if (stoppedBy === "skipped") {
					await pg.engine.exec(
						`UPDATE audit_events_2026_06 SET metadata = jsonb_build_object('body', repeat('a', 8500000)) WHERE id = 'audit-old-beta'`,
					);
				}
				const run = await runD1Retention({
					db: pg.db,
					bucket,
					now: NOW,
					pagePauseMs: 0,
				});
				const result = run.tables.find(
					(table) => table.tableName === "audit_events",
				);
				expect(result).toMatchObject({
					stoppedBy,
					problem,
					archivedRows: 0,
					deletedRows: 0,
				});
				expect(result?.droppedPartitions).toBeUndefined();
				expect(
					[...store.keys()].some((key) =>
						key.startsWith(`${PG_ARCHIVE_PREFIX}audit_events/`),
					),
				).toBe(false);
				expect(
					(await listPgRetentionPartitions(pg.db, auditSpec)).map(
						({ name }) => name,
					),
				).toContain("audit_events_2026_06");
			} finally {
				await pg.close();
			}
		},
	);

	it("keeps Postgres monthly partitions intact when R2 Parquet export fails", async () => {
		const { pg, auditSpec } = await createPartitionedPgFixture();
		const { bucket } = createMemoryR2({ failPut: true });
		try {
			const run = await runD1Retention({
				db: pg.db,
				bucket,
				now: NOW,
				pagePauseMs: 0,
			});
			const auditResult = run.tables.find(
				(t) => t.tableName === "audit_events",
			);
			expect(auditResult?.stoppedBy).toBe("error");
			expect(auditResult?.error).toContain("simulated R2 write failure");
			expect(auditResult?.droppedPartitions).toBeUndefined();

			// Partition is STILL attached and rows are untouched
			const partitions = await listPgRetentionPartitions(pg.db, auditSpec);
			expect(partitions.map((p) => p.name)).toContain("audit_events_2026_06");
		} finally {
			await pg.close();
		}
	});
});

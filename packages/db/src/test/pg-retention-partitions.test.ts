import { expect, it } from "vite-plus/test";
import { PGlite } from "@electric-sql/pglite";
import { pgTableDdl } from "./pg-schema-ddl";
import { createPGliteFacade } from "./pglite-facade";
import {
	RETENTION_PARTITION_TABLES,
	getRetentionPartitionSpec,
	retentionPartitionDdlOptions,
	retentionPartitionOfStatement,
} from "../schema-pg/retention-partitions";
import {
	d1RetentionPolicyCutoff,
	getD1RetentionTableSpec,
} from "../queries/d1-retention";
import {
	dropPgRetentionPartition,
	ensurePgRetentionPartitions,
	isPgPartitionedTable,
	isPgRetentionPartitionExpired,
	listPgRetentionPartitions,
	readPgRetentionPartitionPage,
} from "../queries/d1-retention-partitions";
import type { LogArchivePartition } from "../utils/log-archive";

const PARENTS = `
CREATE TABLE organizations (id text PRIMARY KEY);
CREATE TABLE tedis (id text PRIMARY KEY);
CREATE TABLE apps (id text PRIMARY KEY);
CREATE TABLE items (id text PRIMARY KEY);
`;

it("creates faithful monthly partitions for every eligible retention table", async () => {
	const engine = new PGlite();
	try {
		await engine.exec(PARENTS);
		for (const spec of RETENTION_PARTITION_TABLES) {
			for (const ddl of pgTableDdl(
				spec.table,
				retentionPartitionDdlOptions(spec),
			))
				await engine.exec(ddl);
			await engine.exec(retentionPartitionOfStatement(spec, "2026-11"));
			await engine.exec(retentionPartitionOfStatement(spec, "2026-12"));
		}
		await engine.exec(
			"INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, timestamp) VALUES ('audit-1','org','actor','user','work.read','work_item','2026-11-15T00:00:00Z'), ('audit-2','org','actor','user','work.read','work_item','2026-12-01T00:00:00Z')",
		);
		await engine.exec(
			"INSERT INTO platform_cron_executions (id, schedule_id, cron, scheduled_at, started_at) VALUES ('cron-1','schedule','* * * * *','2026-11-02T00:00:00.000Z','2026-11-02T00:00:01.000Z')",
		);
		expect(
			(await engine.query("SELECT count(*)::int AS count FROM audit_events"))
				.rows,
		).toEqual([{ count: 2 }]);
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS count FROM platform_cron_executions",
				)
			).rows,
		).toEqual([{ count: 1 }]);
	} finally {
		await engine.close();
	}
});

it("ensures, reads, gates and drops expired Postgres monthly partitions", async () => {
	const pg = await createPGliteFacade();
	try {
		await pg.engine.exec(PARENTS);
		await pg.engine.exec("INSERT INTO organizations (id) VALUES ('org-a')");
		const auditPart = getRetentionPartitionSpec("audit_events")!;
		const auditTable = getD1RetentionTableSpec("audit_events")!;
		const cronPart = getRetentionPartitionSpec("platform_cron_executions")!;
		const cronTable = getD1RetentionTableSpec("platform_cron_executions")!;

		for (const spec of [auditPart, cronPart]) {
			for (const ddl of pgTableDdl(
				spec.table,
				retentionPartitionDdlOptions(spec),
			))
				await pg.engine.exec(ddl);
		}

		expect(await isPgPartitionedTable(pg.db, "audit_events")).toBe(true);
		expect(await isPgPartitionedTable(pg.db, "organizations")).toBe(false);

		// One-batch partition creation, idempotent on repeat
		const created = await ensurePgRetentionPartitions(pg.db, auditPart, [
			"2026-06",
			"2026-11",
		]);
		expect(created).toEqual(["audit_events_2026_06", "audit_events_2026_11"]);
		await ensurePgRetentionPartitions(pg.db, auditPart, ["2026-06", "2026-11"]);
		await ensurePgRetentionPartitions(pg.db, cronPart, ["2026-06"]);

		await pg.engine.exec(`
			INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, timestamp)
			VALUES
				('audit-old', 'org-a', 'u1', 'user', 'work.read', 'work_item', '2026-06-15T12:00:00Z'),
				('audit-new', 'org-a', 'u1', 'user', 'work.read', 'work_item', '2026-11-15T12:00:00Z');
			INSERT INTO platform_cron_executions (id, schedule_id, cron, status, scheduled_at, started_at)
			VALUES ('cron-running', 'sched-1', '* * * * *', 'running', '2026-06-10T00:00:00.000Z', '2026-06-10T00:00:01.000Z');
		`);

		const partitions = await listPgRetentionPartitions(pg.db, auditPart);
		expect(partitions.map((p) => p.name)).toEqual([
			"audit_events_2026_06",
			"audit_events_2026_11",
		]);
		const cutoff = d1RetentionPolicyCutoff(
			auditTable,
			new Date("2026-11-28T00:00:00.000Z"),
			{ keepDays: 90 },
		);
		expect(
			isPgRetentionPartitionExpired(auditPart, partitions[0]!, cutoff),
		).toBe(true);
		expect(
			isPgRetentionPartitionExpired(auditPart, partitions[1]!, cutoff),
		).toBe(false);

		const oldRows = await readPgRetentionPartitionPage(
			pg.db,
			auditTable,
			"audit_events_2026_06",
			null,
			10,
		);
		expect(oldRows.map((r) => r.id)).toEqual(["audit-old"]);

		// Refuses to drop non-expired partition
		await expect(
			dropPgRetentionPartition(
				pg.db,
				auditPart,
				auditTable,
				partitions[1]!,
				cutoff,
				[],
				1,
			),
		).rejects.toThrow("non-expired");

		// Refuses to drop without verified receipt
		await expect(
			dropPgRetentionPartition(
				pg.db,
				auditPart,
				auditTable,
				partitions[0]!,
				cutoff,
				[],
				1,
			),
		).rejects.toThrow("missing_archive_receipt");

		// Refuses to drop with mismatched receipt
		const badArchive: LogArchivePartition = {
			id: "audit_events_2026_06",
			table: "audit_events",
			ownerId: "org-a",
			month: "2026-06",
			from: partitions[0]!.from,
			to: partitions[0]!.to,
			objectKey:
				"pg-archive/v1/audit_events/org-a/2026-06/audit_events_2026_06.parquet",
			format: "parquet",
			rowCount: 1,
			createdAt: "2026-11-28T00:00:00.000Z",
			receipt: null,
		};
		await expect(
			dropPgRetentionPartition(
				pg.db,
				auditPart,
				auditTable,
				partitions[0]!,
				cutoff,
				[badArchive],
				1,
			),
		).rejects.toThrow("missing_archive_receipt");

		// Refuses to drop cron partition with a running row
		const cronParts = await listPgRetentionPartitions(pg.db, cronPart);
		const cronCutoff = d1RetentionPolicyCutoff(
			cronTable,
			new Date("2026-11-28T00:00:00.000Z"),
			{ keepDays: 90 },
		);
		const validCronArchive: LogArchivePartition = {
			id: "platform_cron_executions_2026_06",
			table: "platform_cron_executions",
			ownerId: "_platform",
			month: "2026-06",
			from: cronParts[0]!.from,
			to: cronParts[0]!.to,
			objectKey:
				"pg-archive/v1/platform_cron_executions/_platform/2026-06/platform_cron_executions_2026_06.parquet",
			format: "parquet",
			rowCount: 1,
			createdAt: "2026-11-28T00:00:00.000Z",
			receipt: {
				id: "r-cron",
				partitionId: "platform_cron_executions_2026_06",
				table: "platform_cron_executions",
				ownerId: "_platform",
				month: "2026-06",
				objectKey:
					"pg-archive/v1/platform_cron_executions/_platform/2026-06/platform_cron_executions_2026_06.parquet",
				format: "parquet",
				rowCount: 1,
				checksum: "sha256:abc",
				verifiedAt: "2026-11-28T00:00:00.000Z",
			},
		};
		await expect(
			dropPgRetentionPartition(
				pg.db,
				cronPart,
				cronTable,
				cronParts[0]!,
				cronCutoff,
				[validCronArchive],
				1,
			),
		).rejects.toThrow("partition_has_guarded_rows");

		// Drops expired audit partition once receipt verifies and row count matches
		const validAuditArchive: LogArchivePartition = {
			...badArchive,
			receipt: {
				id: "r-audit",
				partitionId: "audit_events_2026_06",
				table: "audit_events",
				ownerId: "org-a",
				month: "2026-06",
				objectKey: badArchive.objectKey,
				format: "parquet",
				rowCount: 1,
				checksum: "sha256:verified",
				verifiedAt: "2026-11-28T00:00:00.000Z",
			},
		};
		expect(
			await dropPgRetentionPartition(
				pg.db,
				auditPart,
				auditTable,
				partitions[0]!,
				cutoff,
				[validAuditArchive],
				1,
			),
		).toBe(true);

		const remaining = await listPgRetentionPartitions(pg.db, auditPart);
		expect(remaining.map((p) => p.name)).toEqual(["audit_events_2026_11"]);
	} finally {
		await pg.close();
	}
});

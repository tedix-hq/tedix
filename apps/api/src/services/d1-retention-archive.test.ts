import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { sql } from "drizzle-orm";
import { coreTable, postgresClientView } from "@tedix/db/core-store/client";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import {
	D1_RETENTION_TABLES,
	readD1RetentionPage,
	listSettledCallCostsToArchive,
	deleteD1RetentionRows,
	d1RetentionPolicyCutoff,
} from "@tedix/db/queries/d1-retention";
import { DatabaseSync } from "node:sqlite";
import { createDbQueryClient } from "@tedix/db/query-client";
import { configureLogStore, createDbClient } from "@tedix/db/client";
import { searchAuditEvents } from "@tedix/db/queries/audit";
import { recordBillingProviderReconciliation } from "@tedix/db/queries/billing/health";
import { setPayAsYouGo } from "@tedix/db/queries/billing/credit-pool";
import { listOrgCallCostLedger } from "@tedix/db/queries/usage-ledger";
import {
	deleteOrganizationLogPartition,
	fenceOrganizationLogPartition,
} from "@tedix/db/queries/log-partitions";
import {
	getExistingGatewayLogIds,
	getProviderSpendWindowTotals,
	insertCallCosts,
} from "@tedix/db/queries/tedi-usage";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { tediCallCosts, tediUsageEvents } from "@tedix/db/schema/tedis";
import { widgetEvents } from "@tedix/db/schema/analytics";
import { workflowRunLedger } from "@tedix/db/schema/workflow-runs";
import { externalAgentAttributions } from "@tedix/db/schema/external-agent-identity";
import { skillRunArtifacts } from "@tedix/db/schema/cognitive";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "@tedix/db/schema/cognitive-runtime";
import { d1RetentionPolicies } from "@tedix/db/schema/d1-retention";
import { kernelRequestEvents } from "@tedix/db/schema/kernel-requests";
import { platformCronExecutions } from "@tedix/db/schema/platform-cron-executions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import { observeCallCostRetention } from "../jobs/call-cost-retention-receipt";
import {
	D1_ARCHIVE_PREFIX,
	readD1RetentionArchiveReceipt,
	writeD1RetentionArchiveReceipt,
} from "./d1-retention-archive-receipts";
import {
	drainStripeMeterOutbox,
	settleUnbilledGatewayCosts,
} from "../jobs/billing-metering";
import {
	archiveChunk,
	archiveSettledOrgCallCosts,
	runD1Retention,
} from "./d1-retention-archive";
import { readPlatformCallCostParitySnapshot } from "./platform-call-cost-parity";

const sendMeterEvent = vi.hoisted(() => vi.fn());
vi.mock("../lib/stripe", () => ({
	getStripe: async () => ({
		billing: { meterEvents: { create: sendMeterEvent } },
	}),
}));

const NOW = new Date("2026-10-21T12:00:00.000Z");
const DAY = 86_400;

class MemoryBucket {
	readonly objects = new Map<string, Uint8Array>();
	readonly metadata = new Map<string, Record<string, string>>();
	failPuts = false;
	/** Simulates a write R2 acknowledged with the wrong size. */
	shortPuts = false;
	puts = 0;
	async put(key: string, value: Uint8Array, options: R2PutOptions) {
		this.puts += 1;
		if (this.failPuts) throw new Error("r2 unavailable");
		if (Buffer.byteLength(key) > 1024)
			throw new Error("put: The specified object name is not valid. (10020)");
		if (
			this.objects.has(key) &&
			!(options.onlyIf instanceof Headers) &&
			options.onlyIf?.etagDoesNotMatch === "*"
		)
			return null;
		if (options.sha256 !== createHash("sha256").update(value).digest("hex"))
			throw new Error("R2 checksum mismatch");
		this.objects.set(key, value);
		this.metadata.set(key, options.customMetadata ?? {});
		return this.head(key);
	}
	head(key: string) {
		const value = this.objects.get(key);
		if (!value) return null;
		return {
			key,
			size: value.byteLength - (this.shortPuts ? 1 : 0),
			checksums: {
				toJSON: () => ({
					sha256: createHash("sha256").update(value).digest("hex"),
				}),
			},
			customMetadata: this.metadata.get(key),
		};
	}
	async list({ prefix }: R2ListOptions) {
		return {
			objects: [...this.objects.keys()]
				.filter((key) => key.startsWith(prefix ?? ""))
				.slice(0, 1)
				.map((key) => ({ key })),
			truncated: false,
		};
	}
	async get(key: string) {
		const value = this.objects.get(key);
		return (
			value && {
				size: value.byteLength,
				customMetadata: this.metadata.get(key),
				arrayBuffer: () => new Response(Uint8Array.from(value)).arrayBuffer(),
			}
		);
	}
}

function fixture(policies: string) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Each case states its own policies; drop the ones migrations seed.
	sqlite.exec("DELETE FROM d1_retention_policies");
	sqlite.exec(
		`INSERT INTO d1_retention_policies(table_name, mode, keep_days, max_rows_per_run, updated_at) VALUES ${policies}`,
	);
	const insert = sqlite.prepare(
		"INSERT INTO audit_events(id, organization_id, actor_id, actor_type, action, resource_type, metadata, timestamp) VALUES(?,?,?,?,?,?,?,?)",
	);
	const insertRuntime = sqlite.prepare(
		"INSERT INTO tedi_runtime_events(id, organization_id, tedi_id, kind, runtime_backend, payload, created_at) VALUES(?,?,?,?,?,?,?)",
	);
	// One transaction per seed: autocommit makes each of the 20k rows a
	// separate commit, which dominated fixture time on a loaded machine.
	const inTransaction = (write: () => void) => {
		sqlite.exec("BEGIN");
		try {
			write();
			sqlite.exec("COMMIT");
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw error;
		}
	};
	const seedRuntime = (ages: number[]) =>
		inTransaction(() =>
			ages.forEach((age, index) =>
				insertRuntime.run(
					`runtime-${index}`,
					"fictional-lighthouse",
					"tedi-ada",
					"tool.completed",
					"custom",
					JSON.stringify({ n: index, body: "x".repeat(64) }),
					new Date(NOW.getTime() - age * DAY * 1000).toISOString(),
				),
			),
		);
	const nowSeconds = Math.floor(NOW.getTime() / 1000);
	const seed = (ages: number[]) =>
		inTransaction(() =>
			ages.forEach((age, index) =>
				insert.run(
					`audit-${index}`,
					"fictional-lighthouse",
					"user-ada",
					"user",
					"security.review",
					"mcp_tool",
					JSON.stringify({ n: index }),
					nowSeconds - age * DAY,
				),
			),
		);
	const count = (table = "audit_events") =>
		Number(
			(
				sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n,
		);
	const policy = (table: string) =>
		sqlite
			.prepare(
				"SELECT last_report AS report, archived_rows_total AS archived, deleted_rows_total AS deleted FROM d1_retention_policies WHERE table_name = ?",
			)
			.get(table) as { report: string; archived: number; deleted: number };
	const d1 = createD1Facade(sqlite);
	return {
		sqlite,
		d1,
		db: createDbQueryClient(d1),
		seed,
		seedRuntime,
		count,
		policy,
	};
}

/** A logs database: the same tables without foreign keys, no parent tables. */
function logsFixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		[
			auditEvents,
			tediRuntimeEvents,
			kernelRuntimeEvents,
			skillRunArtifacts,
			tediCallCosts,
			externalAgentAttributions,
			kernelRequestEvents,
			platformCronExecutions,
			tediUsageEvents,
			widgetEvents,
			workflowRunLedger,
		]
			.flatMap((table) => tableDdl(table, { foreignKeys: false }))
			.join("\n"),
	);
	const count = (table = "audit_events") =>
		Number(
			(
				sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n,
		);
	const d1 = createD1Facade(sqlite);
	return { sqlite, d1, db: createDbQueryClient(d1), count };
}

async function gunzipLines(bytes: Uint8Array): Promise<string[]> {
	const text = await new Response(
		new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
	).text();
	return text.trim().split("\n");
}

it("archives PostgreSQL audit timestamps without losing fractional seconds", async () => {
	const bucket = new MemoryBucket();
	const row = {
		id: "audit-fractional",
		organization_id: "fictional-lighthouse",
		timestamp: 1780272000.123456,
	};
	const receipt = await archiveChunk(
		bucket as unknown as R2Bucket,
		row.organization_id,
		D1_RETENTION_TABLES.audit_events!,
		[
			{
				...row,
				__timestamp: "2026-06-01 00:00:00.123456+00",
				__fingerprint: "[]",
			},
		],
	);
	const lines = await gunzipLines(bucket.objects.get(receipt.objectKey)!);
	expect(lines.map((line) => JSON.parse(line))).toEqual([
		{ ...row, timestamp: "2026-06-01T00:00:00.123456+00:00" },
	]);
});

it.each(["d1", "postgres"])(
	"replays an interrupted settled-call archive on %s without changing the ledger or invoice meter",
	async (store) => {
		const pg = store === "postgres" ? await postgresFixture() : null;
		const main = pg ? null : createMigratedSqlite();
		const db = pg ? pg.db : createDbClient(createD1Facade(main!));
		const logsSqlite = new DatabaseSync(":memory:");
		const logsDirectory = new URL(
			"../../../../packages/db/logs-db/migrations/",
			import.meta.url,
		);
		for (const migration of readdirSync(logsDirectory)
			.filter((file) => file.endsWith(".sql"))
			.sort()) {
			logsSqlite.exec(readFileSync(new URL(migration, logsDirectory), "utf8"));
		}
		const logsBinding = createD1Facade(logsSqlite);
		const logsDb = createDbQueryClient(logsBinding);
		const logsRows = () =>
			logsSqlite.prepare("SELECT * FROM tedi_call_costs").all();
		const bucket = new MemoryBucket();
		const organizationId = "fictional-lighthouse";
		configureLogStore(
			db,
			{ LOGS_DB: logsBinding },
			[],
			pg ? postgresClientView(db) : undefined,
		);

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		try {
			const seed = `
			INSERT INTO organizations (id, name, slug) VALUES ('fictional-lighthouse', 'Lighthouse', 'lighthouse') ON CONFLICT DO NOTHING;
			INSERT INTO billing_plan_versions (id, plan_key, version, status, name, currency,
				max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task, included_monthly_credits, allow_overage,
				credit_fx, effective_at)
			VALUES ('test-plan', 'growth', 9001, 'active', 'Test', 'eur',
				1, 1, 1, 0, TRUE,
				'{"microUsdPerEur":1000000,"source":"https://example.test/","asOf":"2026-10-01"}',
				'2026-10-01T00:00:00.000Z');
			INSERT INTO billing_accounts (organization_id, plan_version_id, billing_mode, status,
				stripe_environment, stripe_customer_id, period_start, period_end)
			VALUES ('fictional-lighthouse', 'test-plan', 'stripe', 'active', 'live', 'cus_fixture',
				'2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
			INSERT INTO billing_usage_reservations
				(id, organization_id, plan_version_id, status, source, provider, model,
				period_start, period_end, idempotency_key, expires_at)
			VALUES ('test-reservation', 'fictional-lighthouse', 'test-plan', 'reserved',
				'kernel', 'workers-ai', 'fixture-model', '2026-10-01T00:00:00.000Z',
				'2026-11-01T00:00:00.000Z', 'reserve-fixture', '2026-11-01T00:00:00.000Z');
		`;
			if (pg) await pg.engine.exec(seed);
			else main!.exec(seed);
			await setPayAsYouGo(db, {
				organizationId,
				enabled: true,
				monthlyCapMicros: 1_000_000,
				now: NOW.toISOString(),
			});
			const call = {
				id: "settled-call",
				orgId: organizationId,
				sessionType: "kernel" as const,
				gatewayLogId: "gateway-call",
				gatewayId: "fixture-gateway",
				snapshotAt: NOW.toISOString(),
				provider: "workers-ai",
				model: "fixture-model",
				billingReservationId: "test-reservation",
				inputTokens: 25,
				totalTokens: 25,
				rawReportedCostUsd: 0.05,
				estimatedCostUsd: 0.05,
				costBasis: "gateway_reported" as const,
			};
			await insertCallCosts(db, [call]);
			await insertCallCosts(db, [
				{
					...call,
					id: "held-call",
					gatewayLogId: "held-gateway-call",
					dataQuality: "quarantined_no_pricing",
				},
			]);
			const ledger = () => listOrgCallCostLedger(db, { organizationId });
			const queue = () => listSettledCallCostsToArchive(db, organizationId, 20);
			const invoiceMeter = () =>
				db.all<{ idempotency_key: string }>(sql`
			SELECT CAST(charge.provider_cost_micros AS integer) AS provider_cost_micros,
				CAST(charge.customer_charge_micros AS integer) AS customer_charge_micros,
				CAST(meter.quantity AS integer) AS quantity, meter.idempotency_key
			FROM billing_usage_charges charge
			JOIN billing_credit_consumptions consumption ON consumption.source_ref = charge.id
			JOIN billing_credit_meter_outbox meter ON meter.consumption_id = consumption.id
		`);
			const archive = () =>
				archiveSettledOrgCallCosts(
					db,
					logsDb,
					bucket as unknown as R2Bucket,
					organizationId,
				);
			const settlement = () =>
				settleUnbilledGatewayCosts(db, "live", undefined, organizationId);
			expect(await settlement()).toMatchObject({
				settled: 1,
				quarantined: 1,
				failed: 0,
			});
			const exactRows = await ledger();
			expect(exactRows.map((row) => row.id)).toEqual([
				"settled-call",
				"held-call",
			]);
			expect(await queue()).toHaveLength(1);

			const invoiceRows = await invoiceMeter();
			expect(invoiceRows).toEqual([
				{
					provider_cost_micros: 50_000,
					customer_charge_micros: 100_000,
					quantity: 10,
					idempotency_key: expect.stringMatching(/^credit-meter:/),
				},
			]);

			sendMeterEvent.mockReset().mockImplementation(async (request) => ({
				identifier: request.identifier,
			}));
			const exportInvoiceMeter = () =>
				drainStripeMeterOutbox(db, "offline-fixture", "live");
			expect(await exportInvoiceMeter()).toEqual({
				claimed: 1,
				sent: 1,
				failed: 0,
			});
			const [invoice] = invoiceRows;
			expect(sendMeterEvent).toHaveBeenCalledWith(
				expect.objectContaining({
					identifier: invoice!.idempotency_key,
					payload: { stripe_customer_id: "cus_fixture", value: "10" },
				}),
				{ idempotencyKey: invoice!.idempotency_key },
			);

			bucket.shortPuts = true;
			await expect(archive()).rejects.toThrow("archive object not confirmed");
			expect(logsRows().length).toBe(1);
			expect(await queue()).toHaveLength(1);
			expect(await ledger()).toEqual(exactRows);

			// Replay the same Gateway identity and retry settlement before the archive drain.
			await insertCallCosts(db, [{ ...call, id: "duplicate-call" }]);
			expect(await settlement()).toMatchObject({
				settled: 0,
				quarantined: 0,
				failed: 0,
			});
			bucket.shortPuts = false;
			expect(await archive()).toEqual({ settledCallCostsArchived: 1 });
			expect(await archive()).toEqual({ settledCallCostsArchived: 0 });
			expect(await ledger()).toEqual(exactRows);
			expect(
				await db.all(sql`SELECT id FROM billing_usage_charges`),
			).toHaveLength(1);
			expect(await queue()).toHaveLength(0);
			expect(logsRows().length).toBe(1);
			expect(bucket.objects.size).toBe(1);
			const [bytes] = bucket.objects.values();
			const [line] = await gunzipLines(bytes!);
			expect(JSON.parse(line!)).toEqual(logsRows()[0]);
			expect(await invoiceMeter()).toEqual(invoiceRows);
			expect(await exportInvoiceMeter()).toEqual({
				claimed: 0,
				sent: 0,
				failed: 0,
			});
			expect(sendMeterEvent).toHaveBeenCalledTimes(1);

			await fenceOrganizationLogPartition(logsDb, organizationId, []);
			await deleteOrganizationLogPartition(logsDb, organizationId);
			expect(logsRows().length).toBe(0);
			expect(() =>
				logsSqlite
					.prepare("INSERT INTO tedi_call_costs (id, org_id) VALUES (?, ?)")
					.run(call.id, organizationId),
			).toThrow("Organization log storage has been purged");
		} finally {
			vi.useRealTimers();
			await pg?.close();
			main?.close();
			logsSqlite.close();
		}
	},
	30_000,
);

describe("runD1Retention", () => {
	it("retains an artifact body and its reachable pointer when moving to logs", async () => {
		const { db, sqlite } = fixture(
			`('skill_run_artifacts','move_to_logs_db',14,10,'2026-10-21')`,
		);
		const logs = logsFixture();
		const key = "fictional-run/bodies/artifact-1";
		sqlite.exec(`INSERT INTO skill_runs
				(id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, completed_at)
				VALUES ('fictional-run', 'fictional-lighthouse', 'skill-example', 'tedi-ada', 'workflow-example', 'production', 'completed', '2026-07-01')`);
		sqlite
			.prepare(
				"INSERT INTO skill_run_artifacts(id,run_id,path,content_r2_key,created_at) VALUES(?,?,?,?,?)",
			)
			.run(
				"artifact-1",
				"fictional-run",
				"result.json",
				key,
				"2026-07-01 10:00:00",
			);
		const bucket = new MemoryBucket();
		const body = new TextEncoder().encode('{"result":"retained"}');
		bucket.objects.set(key, body);
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(bucket.objects.get(key)).toEqual(body);
		expect(result.tables[0]?.problem).toBeNull();
		expect(result.deletedRows).toBe(1);
		expect(
			[...bucket.objects.keys()].some((key) =>
				key.startsWith(
					`${D1_ARCHIVE_PREFIX}skill_run_artifacts/fictional-lighthouse/`,
				),
			),
		).toBe(true);
		expect(
			logs.sqlite
				.prepare(
					"SELECT content_r2_key FROM skill_run_artifacts WHERE id = 'artifact-1'",
				)
				.get(),
		).toEqual({ content_r2_key: key });
	});

	it("dry run reports what it would free and changes no rows", async () => {
		const { db, seedRuntime, count, policy } = fixture(
			"('tedi_runtime_events','dry_run',30,2000,'2026-10-21')",
		);
		seedRuntime([...Array.from({ length: 120 }, () => 120), 1, 1]);
		const bucket = new MemoryBucket();
		const result = await runD1Retention({
			db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(count("tedi_runtime_events")).toBe(122);
		expect(bucket.objects.size).toBe(0);
		expect(result.tables[0]).toMatchObject({
			tableName: "tedi_runtime_events",
			mode: "dry_run",
			eligibleRows: 120,
			deletedRows: 0,
		});
		expect(result.eligibleBytes).toBeGreaterThan(0);
		expect(JSON.parse(policy("tedi_runtime_events").report)).toMatchObject({
			mode: "dry_run",
			eligibleRows: 120,
		});
	});

	it("independently verifies the scheduled archive for each tenant in a mixed page", async () => {
		const logs = logsFixture();
		const { db, seed, sqlite, count } = fixture(
			"('audit_events','move_to_logs_db',90,2000,'2026-10-21')",
		);
		seed([120, 121, 122, 123]);
		sqlite.exec(
			"UPDATE audit_events SET organization_id='fictional-other' WHERE id IN ('audit-1','audit-3')",
		);
		const bucket = new MemoryBucket();
		const archive = bucket as unknown as R2Bucket;
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: archive,
			now: NOW,
			scheduledArchiveBuild: "fixture-build",
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			archivedRows: 4,
			deletedRows: 4,
			objects: 2,
		});
		expect(count()).toBe(0);
		const input = { scheduledTime: NOW.getTime(), table: "audit_events" };
		for (const [org, ids] of [
			["fictional-lighthouse", ["audit-0", "audit-2"]],
			["fictional-other", ["audit-1", "audit-3"]],
		] as const) {
			const { receipt, readback } = await readD1RetentionArchiveReceipt(
				archive,
				org,
				input,
			);
			expect(receipt).toMatchObject({
				organizationId: org,
				runId: `cron-${NOW.getTime()}`,
				build: "fixture-build",
				table: "audit_events",
				policy: { mode: "move_to_logs_db", keepDays: 90, maxRowsPerRun: 2000 },
				cohort: { rowCount: 2 },
			});
			const key = receipt!.objectKey;
			const bytes = bucket.objects.get(key)!;
			const rows = (await gunzipLines(bytes)).map((line) => JSON.parse(line));
			expect(key.startsWith(`${D1_ARCHIVE_PREFIX}audit_events/${org}/`)).toBe(
				true,
			);
			expect(rows.map((row) => row.id).sort()).toEqual(ids);
			expect(rows.every((row) => row.organization_id === org)).toBe(true);
			expect(readback).toEqual({
				status: "verified",
				sha256: createHash("sha256").update(bytes).digest("hex"),
				cohort: receipt!.cohort,
			});

			// R2 metadata is deliberately absent from get(). Alter the bytes in place.
			bytes[0] = bytes[0]! ^ 1;
			expect(
				(await readD1RetentionArchiveReceipt(archive, org, input)).readback,
			).toMatchObject({ status: "checksum_mismatch" });
			bytes[0] = bytes[0]! ^ 1;

			const receiptKey = [...bucket.objects.keys()].find((candidate) =>
				candidate.includes(`/${org}/cron-`),
			)!;
			bucket.objects.delete(receiptKey);
			await writeD1RetentionArchiveReceipt(archive, {
				...receipt!,
				cohort: { ...receipt!.cohort, rowContentsSha256: "0".repeat(64) },
			});
			expect(
				(await readD1RetentionArchiveReceipt(archive, org, input)).readback,
			).toMatchObject({ status: "cohort_mismatch" });
		}
		expect(
			await readD1RetentionArchiveReceipt(
				archive,
				"fictional-unrelated",
				input,
			),
		).toEqual({ receipt: null, readback: null, nextCursor: null });
		expect(
			(
				await readD1RetentionArchiveReceipt(archive, "fictional-other", {
					...input,
					scheduledTime: NOW.getTime() + 1,
				})
			).receipt,
		).toBeNull();
	});

	it("archives expired rows to R2 before deleting exactly those rows", async () => {
		const logs = logsFixture();
		const { db, seed, count, policy } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed([...Array.from({ length: 620 }, () => 120), 5, 2]);
		const bucket = new MemoryBucket();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			archivedRows: 620,
			deletedRows: 620,
			objects: 2,
			stoppedBy: "done",
		});
		expect(count()).toBe(2);
		const keys = [...bucket.objects.keys()].sort();
		expect(keys[0]?.startsWith(`${D1_ARCHIVE_PREFIX}audit_events/`)).toBe(true);
		const archived = await Promise.all(
			keys.map((key) => gunzipLines(bucket.objects.get(key) as Uint8Array)),
		);
		const rows = archived.flat().map((line) => JSON.parse(line));
		expect(rows).toHaveLength(620);
		expect(rows[0]).toMatchObject({ id: "audit-0", __rowid: 1 });
		expect(policy("audit_events")).toMatchObject({
			archived: 620,
			deleted: 620,
		});
	});

	it("keeps rows when the archive write fails and resumes on the next run", async () => {
		const logs = logsFixture();
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 60 }, () => 120));
		const bucket = new MemoryBucket();
		bucket.failPuts = true;
		const failed = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(failed.tables[0]).toMatchObject({
			stoppedBy: "error",
			deletedRows: 0,
		});
		expect(count()).toBe(60);

		bucket.failPuts = false;
		await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(count()).toBe(0);
	});

	it("moves only allowlisted telemetry after 14 days", async () => {
		const { db, seed, sqlite, policy } = fixture(
			"('audit_events','move_to_logs_db',90,2000,'2026-10-21')",
		);
		const actions = [
			"mcp.tool.execute",
			"mcp.tool.error",
			"mcp.code.execute",
			"mcp.code.error",
			"mcp.prompt.execute",
			"mcp.prompt.error",
			"mcp.resource.read",
			"mcp.resource.error",
		];
		seed([30, 30, 30, 30, 14, 13, ...actions.map(() => 15), 91, 90]);
		const setAction = sqlite.prepare(
			"UPDATE audit_events SET action = ? WHERE id = ?",
		);
		[
			"security.review",
			"payment.captured",
			"mcp.access.denied",
			"mcp.future.execute",
			"mcp.tool.execute",
			"mcp.tool.execute",
			...actions,
			"payment.captured",
			"payment.captured",
		].forEach((action, index) => setAction.run(action, `audit-${index}`));
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			movedRows: 9,
			archivedRows: 9,
			deletedRows: 9,
			stoppedBy: "done",
		});
		expect(result.tables[0]?.error).toBeUndefined();
		expect(
			sqlite.prepare("SELECT id FROM audit_events ORDER BY rowid").all(),
		).toEqual(
			[0, 1, 2, 3, 4, 5, 15].map((index) => ({ id: `audit-${index}` })),
		);
		expect(logs.count()).toBe(9);
		const archived = (
			await Promise.all([...bucket.objects.values()].map(gunzipLines))
		)
			.flat()
			.map((line) => JSON.parse(line).id)
			.sort();
		expect(archived).toEqual(
			[6, 7, 8, 9, 10, 11, 12, 13, 14].map((index) => `audit-${index}`).sort(),
		);
		expect(JSON.parse(policy("audit_events").report)).toMatchObject({
			keepDays: 90,
			telemetryKeepDays: 14,
			movedRows: 9,
			error: null,
		});
	});

	it("never deletes a row whose logs copy did not read back identical", async () => {
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 40 }, () => 120));
		const logs = logsFixture();
		// A logs database that silently loses every tenth row.
		logs.sqlite.exec(
			"CREATE TRIGGER lose_rows AFTER INSERT ON audit_events WHEN NEW.id LIKE '%0' BEGIN DELETE FROM audit_events WHERE id = NEW.id; END;",
		);
		const bucket = new MemoryBucket();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			stoppedBy: "error",
			movedRows: 0,
			deletedRows: 0,
		});
		expect(result.tables[0]?.error).toContain("logs copy not verified");
		expect(count()).toBe(40);
		expect(bucket.objects.size).toBe(0);
	});

	it("resumes a move that stopped between the logs copy and the delete", async () => {
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 60 }, () => 120));
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		bucket.failPuts = true;
		const failed = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(failed.tables[0]).toMatchObject({
			stoppedBy: "error",
			deletedRows: 0,
		});
		expect(count()).toBe(60);
		expect(logs.count()).toBe(60);

		bucket.failPuts = false;
		const resumed = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(resumed.tables[0]).toMatchObject({ movedRows: 60, deletedRows: 60 });
		expect(count()).toBe(0);
		expect(logs.count()).toBe(60);
	});

	it("keeps rows when R2 acknowledges a different size than was written", async () => {
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 30 }, () => 120));
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		bucket.shortPuts = true;
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			stoppedBy: "error",
			deletedRows: 0,
			archivedRows: 0,
		});
		expect(result.tables[0]?.error).toContain("archive object not confirmed");
		expect(count()).toBe(30);
	});

	it("finds and rechecks a pending call on a later tick while source retirement is guarded", async () => {
		const { db, d1, sqlite, count, policy } = fixture(
			"('tedi_call_costs','move_to_logs_db',90,5000,'2026-10-21')",
		);
		sqlite.exec(`INSERT INTO tedi_call_costs
			(id,gateway_log_id,gateway_id,snapshot_at,model,created_at)
			WITH RECURSIVE numbers(n) AS (
				VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 500
			)
			SELECT printf('platform-%03d',n),printf('log-%03d',n),'gateway',
				'2024-01-01','model','2024-01-01' FROM numbers;
			INSERT INTO tedi_call_costs
			(id,org_id,billing_reservation_id,gateway_log_id,gateway_id,snapshot_at,model,created_at)
			VALUES ('reserved','org','reservation','pending-log','gateway',
				'2024-01-01','model','2024-01-01')`);
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			for (let tick = 0; tick < 3; tick++) {
				const now = new Date(NOW.getTime() + tick * 86_400_000);
				const receipt = observeCallCostRetention(createDbClient(d1), {}, now);
				const result = await runD1Retention({
					db,
					logsDb: logs.db,
					bucket: bucket as unknown as R2Bucket,
					now,
					pagePauseMs: 0,
					observeCallCostPolicy: receipt.before,
				});
				expect(result.tables[0]).toMatchObject({
					problem: "call_cost_source_retirement_disabled",
					deletedRows: 0,
					scanAfter: null,
				});
				await receipt.after(result.tables[0]);
				expect(JSON.parse(policy("tedi_call_costs").report)).toMatchObject({
					scanAfter: null,
					callCostObservationAfter:
						tick === 1 ? null : { timestamp: "2024-01-01", id: "platform-500" },
				});
			}
			const receipts = consoleLog.mock.calls.map(([line]) => JSON.parse(line));
			expect(receipts.map(({ status }) => status)).toEqual([
				"incomplete_scan",
				"incomplete_scan",
				"measured",
				"measured",
				"incomplete_scan",
				"incomplete_scan",
			]);
			expect(receipts[2]).toMatchObject({
				scannedRows: 1,
				resumedFromCursor: true,
				coverageComplete: false,
			});
			expect(receipts[2].rows).toHaveLength(1);
			expect(receipts[3]).toMatchObject({
				observationId: receipts[2].observationId,
				runId: receipts[2].runId,
				rows: [{ ...receipts[2].rows[0], state: "pending" }],
			});
			expect(count("tedi_call_costs")).toBe(501);
			expect(logs.count("tedi_call_costs")).toBe(0);
			expect(bucket.objects.size).toBe(0);
		} finally {
			consoleLog.mockRestore();
			sqlite.close();
			logs.sqlite.close();
		}
	});

	it("archives usage events under their tedi's organization and keeps unfinished workflow runs", async () => {
		const { db, sqlite, count } = fixture(
			"('tedi_usage_events','move_to_logs_db',30,5000,'2026-10-21'), ('workflow_run_ledger','move_to_logs_db',90,5000,'2026-10-21')",
		);
		sqlite.exec(`INSERT INTO tedis(id, organization_id, name, slug) VALUES ('tedi-1','fictional-lighthouse','Tedi','tedi');
			INSERT INTO tedi_usage_events(id, tedi_id, event_type, started_at, created_at) VALUES
			('usage-old','tedi-1','invocation','2024-01-01T00:00:00Z','2024-01-01 00:00:00');
			INSERT INTO workflow_run_ledger(id, workflow_type, workflow_id, trigger, status, started_at) VALUES
			('run-done','sync','w1','cron','completed','2024-01-01T00:00:00Z'),
			('run-open','sync','w2','cron','running','2024-01-01T00:00:00Z');`);
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(
			result.tables.map((table) => [
				table.tableName,
				table.movedRows,
				table.error,
			]),
		).toEqual([
			["tedi_usage_events", 1, undefined],
			["workflow_run_ledger", 1, undefined],
		]);
		expect(count("workflow_run_ledger")).toBe(1);
		expect(logs.count("tedi_usage_events")).toBe(1);
		const keys = [...bucket.objects.keys()];
		expect(
			keys.some((key) =>
				key.startsWith("d1-archive/v1/tedi_usage_events/fictional-lighthouse/"),
			),
		).toBe(true);
		expect(
			keys.some((key) =>
				key.startsWith("d1-archive/v1/workflow_run_ledger/_platform/"),
			),
		).toBe(true);
	});

	it("reports a missing logs binding and changes nothing", async () => {
		const { db, seed, count, policy } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21'), ('tedi_call_costs','copy_to_logs_db',400,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 10 }, () => 120));
		const result = await runD1Retention({
			db,
			bucket: new MemoryBucket() as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables.map((table) => table.problem)).toEqual([
			"logs_db_missing",
			"logs_db_missing",
		]);
		expect(count()).toBe(10);
		expect(JSON.parse(policy("audit_events").report)).toMatchObject({
			problem: "logs_db_missing",
		});
	});

	it.each(["delete", "archive_then_delete", "unknown"])(
		"refuses unsupported %s policies without touching rows",
		async (mode) => {
			const { db, seed, count, policy } = fixture(
				`('audit_events','${mode}',90,2000,'2026-10-21'), ('organizations','${mode}',90,2000,'2026-10-21')`,
			);
			seed(Array.from({ length: 10 }, () => 200));
			const result = await runD1Retention({ db, now: NOW });
			expect(result.tables.map((table) => table.problem)).toEqual([
				"unsupported_mode",
				"unsupported_table",
			]);
			expect(count()).toBe(10);
			expect(JSON.parse(policy("audit_events").report)).toMatchObject({
				problem: "unsupported_mode",
			});
		},
	);
});

async function postgresFixture() {
	const fixture = await createPGliteFacade();
	try {
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../../../packages/db/drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		await fixture.engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('fictional-lighthouse','Lighthouse','lighthouse'); INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('tedi-ada','fictional-lighthouse','Ada','ada','active')",
		);
		return fixture;
	} catch (error) {
		await fixture.close();
		throw error;
	}
}

it("moves Postgres pages with stable timestamp ties and copies only finalized platform costs across replay", async () => {
	const pg = await postgresFixture();
	const logs = logsFixture();
	const bucket = new MemoryBucket();
	try {
		const { db, engine } = pg;
		// Validate every supported projection and delete guard against the real PG schema.
		for (const spec of Object.values(D1_RETENTION_TABLES)) {
			expect(await readD1RetentionPage(db, spec, null, 1)).toEqual([]);
			expect(
				await deleteD1RetentionRows(
					db,
					spec,
					[{ id: "absent", __fingerprint: "[]" }],
					d1RetentionPolicyCutoff(spec, NOW, { keepDays: 90 }),
				),
			).toBe(0);
		}
		await engine.exec(`
   INSERT INTO d1_retention_policies(table_name,mode,keep_days,max_rows_per_run,updated_at) VALUES
    ('tedi_runtime_events','move_to_logs_db',14,10000,'2026-10-21'),
    ('audit_events','move_to_logs_db',90,10000,'2026-10-21'),
    ('tedi_call_costs','copy_to_logs_db',90,1,'2026-10-21');
   INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,kind,runtime_backend,payload,sequence,created_at)
    SELECT 'runtime-' || lpad(n::text,4,'0'),'fictional-lighthouse','tedi-ada','tool.completed','custom','{"body":"portable"}'::jsonb,n,'2026-07-01'
    FROM generate_series(500,0,-1) n;
   INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,kind,runtime_backend,created_at)
    VALUES ('retained','fictional-lighthouse','tedi-ada','tool.completed','custom','2026-10-20');
   INSERT INTO organizations(id,name,slug) VALUES ('fictional-harbor','Harbor','harbor');
   INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,metadata,timestamp) VALUES
    ('audit-old','fictional-lighthouse','user-ada','user','security.review','work_item','{"ok":true}','2026-06-01T00:00:00.123456Z'),
    ('audit-harbor','fictional-harbor','user-ben','user','security.review','work_item','{}','2026-06-01T00:00:00Z'),
    ('audit-telemetry','fictional-lighthouse','user-ada','user','mcp.tool.execute','mcp_tool','{"count":3}','2026-09-21T00:00:00Z'),
    ('audit-retained','fictional-lighthouse','user-ada','user','security.review','work_item','{}','2026-09-21T00:00:00Z');
   INSERT INTO tedi_call_costs(id,org_id,gateway_log_id,gateway_id,snapshot_at,model,success,cached,usage_kind,usage_unit,usage_quantity,created_at) VALUES
    ('quarantined','fictional-lighthouse','quarantined','gateway','2024-01-01','model',true,false,NULL,NULL,NULL,'2024-01-01'),
    ('provider-settled','fictional-lighthouse','provider-settled','gateway','2024-01-01','model',true,true,'image','image',1,'2024-01-01'),
    ('pending-token','fictional-lighthouse','pending-token','gateway','2024-01-01','model',true,false,NULL,NULL,NULL,'2024-01-01'),
    ('pending-provider','fictional-lighthouse','pending-provider','gateway','2024-01-01','model',true,false,'image','image',1,'2024-01-01'),
    ('platform-pending',NULL,'platform-pending','gateway','2024-01-01','model',true,false,'image','image',1,'2024-01-01'),
    ('recent','fictional-lighthouse','recent','gateway','2026-10-20','model',false,false,NULL,NULL,NULL,'2026-10-20');
   INSERT INTO tedi_call_costs(id,org_id,gateway_log_id,gateway_id,snapshot_at,model,provider,cost_basis,estimated_cost_usd,raw_reported_cost_usd,total_tokens,created_at) VALUES
    ('platform-final',NULL,'platform-final','gateway','2024-01-01','model','workers-ai','gateway_reported',0.125,0.125,12,'2024-01-01'),
    ('platform-zero',NULL,'platform-zero','gateway','2024-01-01','model','workers-ai','gateway_reported',0,0,0,'2024-01-01'),
    ('synthetic-zero',NULL,'synthetic-zero','gateway','2024-01-01','model','workers-ai','gateway_reported',0,NULL,0,'2024-01-01');
   INSERT INTO billing_usage_quarantines(id,gateway_log_id,reason,source_snapshot_at) VALUES ('quarantine','quarantined','unreserved','2024-01-01');
   INSERT INTO billing_provider_usage(id,gateway_log_id,provider,model,usage_kind,unit,quantity,occurred_at) VALUES ('receipt','provider-settled','provider','model','image','image',1,'2024-01-01');
  `);
		const count = async (table: string) =>
			Number(
				(
					await engine.query<{ n: number }>(
						`SELECT count(*)::int AS n FROM ${table}`,
					)
				).rows[0]!.n,
			);
		configureLogStore(db, { LOGS_DB: logs.d1 }, [], postgresClientView(db));
		const spendWindow = { provider: "workers-ai", since: "2024-01-01" };
		const spendBefore = await getProviderSpendWindowTotals(db, spendWindow);
		expect(spendBefore).toEqual({
			callCount: 3,
			totalTokens: 12,
			knownCostUsd: 0.125,
			quarantinedCalls: 0,
		});
		const reconcilePlatformSpend = async () => {
			const spend = await getProviderSpendWindowTotals(db, spendWindow);
			return recordBillingProviderReconciliation(db, {
				id: "platform-reconciliation",
				provider: "workers-ai",
				providerResource: "",
				periodStart: "2024-01-01",
				periodEnd: "2024-02-01",
				providerCostMicros: 125_000,
				ledgerCostMicrosOverride: Math.round(spend.knownCostUsd * 1_000_000),
				usageRowCountOverride: spend.callCount,
				evidenceRef: "test:workers-ai",
				reconciledBy: "billing-test",
				now: NOW.toISOString(),
			});
		};
		const reconciliationBefore = await reconcilePlatformSpend();
		expect(reconciliationBefore).toMatchObject({
			ledgerCostMicros: 125_000,
			usageRowCount: 3,
			varianceMicros: 0,
		});

		const before = await searchAuditEvents(db, {
			organizationId: "fictional-lighthouse",
		});
		expect([
			await count("tedi_runtime_events"),
			await count("audit_events"),
			await count("tedi_call_costs"),
		]).toEqual([502, 4, 9]);
		const copyReceipt =
			vi.fn<
				NonNullable<Parameters<typeof runD1Retention>[0]["onCopyReceipt"]>
			>();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
			onCopyReceipt: copyReceipt,
		});
		expect(
			result.tables.map((t) => ({
				table: t.tableName,
				moved: t.movedRows,
				error: t.error,
			})),
		).toEqual([
			{ table: "audit_events", moved: 3, error: undefined },
			{ table: "tedi_call_costs", moved: 0, error: undefined },
			{ table: "tedi_runtime_events", moved: 501, error: undefined },
		]);
		expect([
			await count("tedi_runtime_events"),
			await count("audit_events"),
			await count("tedi_call_costs"),
		]).toEqual([1, 1, 9]);
		expect([
			logs.count("tedi_runtime_events"),
			logs.count("audit_events"),
			logs.count("tedi_call_costs"),
		]).toEqual([501, 3, 1]);
		const auditReceipts = copyReceipt.mock.calls
			.map(([receipt]) => receipt)
			.filter(({ table }) => table === "audit_events");
		expect(auditReceipts).toHaveLength(2);
		for (const [organizationId, expectedRows] of [
			["fictional-harbor", 1],
			["fictional-lighthouse", 2],
		] as const) {
			const receipt = auditReceipts.find(
				(r) => r.organizationId === organizationId,
			)!;
			expect(receipt).toMatchObject({
				page: 1,
				policy: { mode: "move_to_logs_db", keepDays: 90, maxRowsPerRun: 10000 },
				cutoff: d1RetentionPolicyCutoff(
					D1_RETENTION_TABLES.audit_events!,
					NOW,
					{ keepDays: 90 },
				),
				postgres: { before: expectedRows, after: 0 },
				logsDb: { before: 0, after: expectedRows, matching: expectedRows },
				movedRows: expectedRows,
				movedRowIndexes: "all",
			});
			const object = bucket.objects.get(receipt.archive.key)!;
			expect(createHash("sha256").update(object).digest("hex")).toBe(
				receipt.archive.sha256,
			);
			expect(
				(await gunzipLines(object)).map(
					(row) => JSON.parse(row).organization_id,
				),
			).toEqual(Array(expectedRows).fill(organizationId));
		}
		const after = await searchAuditEvents(db, {
			organizationId: "fictional-lighthouse",
		});
		expect(after.data).toEqual(before.data);
		expect(
			(await searchAuditEvents(db, { organizationId: "other-tenant" })).data,
		).toEqual([]);
		expect(
			logs.sqlite
				.prepare(
					"SELECT payload,sequence FROM tedi_runtime_events WHERE id='runtime-0500'",
				)
				.get(),
		).toEqual({ payload: '{"body": "portable"}', sequence: 500 });
		const tick = async () =>
			(
				await runD1Retention({
					db,
					logsDb: logs.db,
					bucket: bucket as unknown as R2Bucket,
					now: NOW,
					pagePauseMs: 0,
				})
			).tables.find((table) => table.tableName === "tedi_call_costs");
		bucket.failPuts = true;
		expect(await tick()).toMatchObject({
			stoppedBy: "error",
			archivedRows: 0,
			deletedRows: 0,
			scanAfter: { timestamp: "2024-01-01", id: "platform-pending" },
		});
		expect(logs.count("tedi_call_costs")).toBe(2);

		// Ingestion replays the page after the copy but before archive confirmation.
		expect(
			await insertCallCosts(db, [
				{
					id: "new-replay-id",
					gatewayLogId: "platform-zero",
					gatewayId: "gateway",
					model: "model",
					snapshotAt: "2024-01-01",
				},
			]),
		).toEqual([]);
		expect(
			await getExistingGatewayLogIds(db, "gateway", ["platform-zero"]),
		).toEqual(["platform-zero"]);
		expect(await reconcilePlatformSpend()).toEqual(reconciliationBefore);

		bucket.failPuts = false;
		expect(await tick()).toMatchObject({ archivedRows: 1, deletedRows: 0 });
		expect(await getProviderSpendWindowTotals(db, spendWindow)).toEqual(
			spendBefore,
		);
		expect(await reconcilePlatformSpend()).toEqual(reconciliationBefore);
		expect(await count("tedi_call_costs")).toBe(9);
		const logsSpend = await getProviderSpendWindowTotals(logs.db, spendWindow);
		expect(logsSpend).toEqual({ ...spendBefore, callCount: 2 });
		const copies = [...bucket.objects.entries()].filter(([key]) =>
			key.startsWith("d1-archive/v1/tedi_call_costs/_platform/"),
		);
		const archivedIds = (
			await Promise.all(copies.map(([, bytes]) => gunzipLines(bytes)))
		)
			.flat()
			.map((line) => JSON.parse(line).id)
			.sort();
		expect(archivedIds).toEqual(["platform-final", "platform-zero"]);

		const input = {
			workItemId: crypto.randomUUID(),
			attemptId: crypto.randomUUID(),
			archiveDay: "2024-01-01",
			row: {
				id: "platform-zero",
				archiveKey: copies.find(([key]) => key.includes("/platform-zero-"))![0],
			},
			billing: {
				periodStart: "2024-01-01",
				periodEnd: "2024-02-01",
				providerResource: "",
			},
		};
		const inspect = (row = input.row) =>
			readPlatformCallCostParitySnapshot({
				db,
				logs: logs.db,
				bucket: bucket as unknown as R2Bucket,
				input: { ...input, row },
			});
		const puts = bucket.puts;
		expect(await inspect()).toMatchObject({
			policy: { mode: "copy_to_logs_db", deletedRowsTotal: 0 },
			archive: { keys: [expect.stringContaining("/_platform/2024-01-01/")] },
			row: {
				core: { gatewayLogId: "platform-zero", gatewayIdentity: "same_row" },
				logs: { status: "match", divergentColumns: [] },
				archive: {
					status: "match",
					sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
				},
			},
			billing: {
				spend: spendBefore,
				reconciliation: { ledgerCostMicros: 125_000, varianceMicros: 0 },
			},
		});
		expect(
			await inspect({ id: "pending-token", archiveKey: input.row.archiveKey }),
		).toMatchObject({
			row: {
				core: null,
				logs: { status: "missing" },
				archive: { status: "missing" },
			},
		});
		expect(bucket.puts).toBe(puts);
		bucket.objects.set(input.row.archiveKey, new Uint8Array([0, 1]));
		await expect(inspect()).rejects.toThrow("checksum mismatch");
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
}, 30000);

it("keeps Postgres source rows on copy or R2 failure, and rechecks updates before deleting", async () => {
	const pg = await postgresFixture();
	const logs = logsFixture();
	const bucket = new MemoryBucket();
	try {
		const { db, engine } = pg;
		await db.insert(coreTable(db, d1RetentionPolicies)).values({
			tableName: "tedi_runtime_events",
			mode: "move_to_logs_db",
			keepDays: 14,
			maxRowsPerRun: 10,
			updatedAt: NOW.toISOString(),
		});
		await db.insert(coreTable(db, tediRuntimeEvents)).values({
			id: "event",
			organizationId: "fictional-lighthouse",
			tediId: "tedi-ada",
			kind: "tool.completed",
			runtimeBackend: "custom",
			payload: { version: 1 },
			createdAt: "2026-07-01",
		});
		const copyReceipt = vi.fn();
		const run = () =>
			runD1Retention({
				db,
				logsDb: logs.db,
				bucket: bucket as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
				onCopyReceipt: copyReceipt,
			});
		logs.sqlite.exec(
			"CREATE TRIGGER lose_row AFTER INSERT ON tedi_runtime_events BEGIN DELETE FROM tedi_runtime_events WHERE id=NEW.id; END",
		);
		expect((await run()).tables[0]?.error).toContain("logs copy not verified");
		expect(bucket.puts).toBe(0);
		logs.sqlite.exec("DROP TRIGGER lose_row");
		bucket.failPuts = true;
		expect((await run()).tables[0]?.error).toContain("r2 unavailable");
		expect(copyReceipt).not.toHaveBeenCalled();
		expect(
			(await engine.query("SELECT id FROM tedi_runtime_events")).rows,
		).toEqual([{ id: "event" }]);
		bucket.failPuts = false;
		const put = bucket.put.bind(bucket);
		bucket.put = async (...args) => {
			await engine.exec(
				`UPDATE tedi_runtime_events SET payload='{"version":2}'::jsonb WHERE id='event'`,
			);
			return put(...args);
		};
		expect((await run()).tables[0]).toMatchObject({
			deletedRows: 0,
			skippedRows: 1,
		});
		expect(copyReceipt).toHaveBeenLastCalledWith(
			expect.objectContaining({
				postgres: { before: 1, after: 1 },
				logsDb: { before: 1, after: 1, matching: 1 },
				movedRowIndexes: [],
			}),
		);
		bucket.put = put;
		expect((await run()).tables[0]).toMatchObject({
			deletedRows: 1,
			conflictedRows: 1,
		});
		expect(copyReceipt).toHaveBeenLastCalledWith(
			expect.objectContaining({
				postgres: { before: 1, after: 0 },
				logsDb: { before: 1, after: 1, matching: 0 },
				movedRowIndexes: [],
			}),
		);
		const archived = (
			await Promise.all([...bucket.objects.values()].map(gunzipLines))
		)
			.flat()
			.map((line) => JSON.parse(line));
		expect(
			new Set(archived.map((row) => JSON.parse(row.payload).version)),
		).toEqual(new Set([1, 2]));
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
}, 30000);

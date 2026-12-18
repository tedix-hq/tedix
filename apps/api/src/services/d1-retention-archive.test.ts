import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { sql } from "drizzle-orm";
import { postgresClientView } from "@tedix/db/core-store/client";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import {
	D1_RETENTION_TABLES,
	d1RetentionPolicyCutoff,
} from "@tedix/db/queries/d1-retention";
import {
	listSettledCallCostsToArchive,
	readD1RetentionPage,
} from "@tedix/db/queries/d1-retention-rows";
import { deleteD1RetentionRows } from "@tedix/db/queries/d1-retention-guards";
import { DatabaseSync } from "node:sqlite";
import { createDbQueryClient } from "@tedix/db/query-client";
import { configureLogStore, createDbClient } from "@tedix/db/client";
import { searchAuditEvents } from "@tedix/db/queries/audit";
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
import { kernelRequestEvents } from "@tedix/db/schema/kernel-requests";
import { platformCronExecutions } from "@tedix/db/schema/platform-cron-executions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	readD1RetentionArchiveReceipt,
	writeD1RetentionArchiveReceipt,
} from "./d1-retention-archive-receipts";
import { settleUnbilledGatewayCosts } from "../jobs/billing-metering";
import { runD1Retention } from "./d1-retention-archive";
import {
	archiveChunk,
	archiveSettledOrgCallCosts,
	publishArchiveReceipts,
} from "./d1-retention-archive-chunks";
import { readPlatformCallCostParitySnapshot } from "./platform-call-cost-parity";

// Settlement must never reach the real Stripe client.
vi.mock("../lib/stripe", () => ({ getStripe: async () => ({}) }));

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

it.each(["d1", "postgres"])(
	"replays an interrupted settled-call archive on %s without changing the ledger or its charge",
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
		`;
			if (pg) await pg.engine.exec(seed);
			else main!.exec(seed);
			const embeddedAttribution = {
				appId: "33333333-3333-4333-8333-333333333333",
				appName: "Example app",
				userId: "opaque-user",
				conversationId: "tedi:ledger:embed:session",
			};
			const call = {
				id: "settled-call",
				orgId: organizationId,
				sessionType: "kernel" as const,
				gatewayLogId: "gateway-call",
				gatewayId: "fixture-gateway",
				snapshotAt: NOW.toISOString(),
				provider: "workers-ai",
				model: "fixture-model",
				billingReservationId: "test-hold",
				inputTokens: 25,
				totalTokens: 25,
				rawReportedCostUsd: 0.05,
				estimatedCostUsd: 0.05,
				costBasis: "gateway_reported" as const,
				embeddedAttribution,
			};
			await insertCallCosts(db, [
				call,
				{
					...call,
					id: "held-call",
					gatewayLogId: "held-gateway-call",
					dataQuality: "quarantined_no_pricing",
					embeddedAttribution: null,
				},
			]);
			const ledger = () => listOrgCallCostLedger(db, { organizationId });
			const queue = () => listSettledCallCostsToArchive(db, organizationId, 20);
			const charges = () =>
				db.all(sql`
			SELECT id AS charge_id, gateway_log_id, credits FROM billing_usage_charges
		`);
			const archive = () =>
				archiveSettledOrgCallCosts(
					db,
					logsDb,
					bucket as unknown as R2Bucket,
					organizationId,
				);
			const settlement = () =>
				settleUnbilledGatewayCosts(
					db,
					{
						wallet: async () => ({
							found: true,
							credits: 5,
							periodStart: "2026-10-01T00:00:00.000Z",
							periodEnd: "2026-11-01T00:00:00.000Z",
						}),
					},
					organizationId,
				);
			expect(await settlement()).toMatchObject({ settled: 1, quarantined: 1 });
			const exactRows = await ledger();
			expect(exactRows.map((row) => row.id)).toEqual([
				"settled-call",
				"held-call",
			]);
			expect(exactRows[0]?.embeddedAttribution).toEqual(embeddedAttribution);
			expect(await queue()).toHaveLength(1);

			const chargeRows = await charges();
			expect(chargeRows).toHaveLength(1);

			bucket.shortPuts = true;
			await expect(archive()).rejects.toThrow("archive object not confirmed");
			expect(logsRows().length).toBe(1);
			expect(await queue()).toHaveLength(1);
			expect(await ledger()).toEqual(exactRows);

			// Replay the same Gateway identity and retry settlement before the archive drain.
			await insertCallCosts(db, [{ ...call, id: "duplicate-call" }]);
			expect(await settlement()).toMatchObject({ settled: 0, failed: 0 });
			bucket.shortPuts = false;
			expect(await archive()).toEqual({ settledCallCostsArchived: 1 });
			expect(await archive()).toEqual({ settledCallCostsArchived: 0 });
			expect(await ledger()).toEqual(exactRows);
			expect(await queue()).toHaveLength(0);
			expect(logsRows().length).toBe(1);
			expect(bucket.objects.size).toBe(1);
			const [bytes] = bucket.objects.values();
			const [line] = await gunzipLines(bytes!);
			expect(JSON.parse(line!)).toEqual(logsRows()[0]);
			expect(await charges()).toEqual(chargeRows);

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

type RetentionOptions = Parameters<typeof runD1Retention>[0];
const retain = (
	db: RetentionOptions["db"],
	logsDb?: RetentionOptions["logsDb"],
	bucket?: MemoryBucket,
	extra: Partial<RetentionOptions> = {},
) =>
	runD1Retention({
		db,
		logsDb,
		bucket: bucket as unknown as R2Bucket | undefined,
		now: NOW,
		pagePauseMs: 0,
		...extra,
	});

const archivedRows = async (bucket: MemoryBucket) =>
	(await Promise.all([...bucket.objects.values()].map(gunzipLines)))
		.flat()
		.map((line) => JSON.parse(line));

describe("runD1Retention", () => {
	it("retains an artifact body and its reachable pointer when moving to logs", async () => {
		const { db, sqlite } = fixture(
			`('skill_run_artifacts','move_to_logs_db',14,10,'2026-10-21')`,
		);
		const logs = logsFixture();
		const key = "fictional-run/bodies/artifact-1";
		sqlite.exec(`INSERT INTO skill_runs
				(id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, completed_at)
				VALUES ('fictional-run', 'fictional-lighthouse', 'skill-example', 'tedi-ada', 'workflow-example', 'production', 'completed', '2026-07-01');
			INSERT INTO skill_run_artifacts(id,run_id,path,content_r2_key,created_at)
				VALUES ('artifact-1', 'fictional-run', 'result.json', '${key}', '2026-07-01 10:00:00')`);
		const bucket = new MemoryBucket();
		const body = new TextEncoder().encode('{"result":"retained"}');
		bucket.objects.set(key, body);
		const result = await retain(db, logs.db, bucket);
		expect(bucket.objects.get(key)).toEqual(body);
		expect(result.tables[0]).toMatchObject({ problem: null, deletedRows: 1 });
		// The body plus one archive object for the moved row.
		expect(bucket.objects.size).toBe(2);
		expect(
			logs.sqlite
				.prepare(
					"SELECT content_r2_key FROM skill_run_artifacts WHERE id = 'artifact-1'",
				)
				.get(),
		).toEqual({ content_r2_key: key });
	});

	it("dry run reports what it would free and changes no rows", async () => {
		const { db, seedRuntime, count } = fixture(
			"('tedi_runtime_events','dry_run',30,2000,'2026-10-21')",
		);
		seedRuntime([...Array.from({ length: 120 }, () => 120), 1, 1]);
		const bucket = new MemoryBucket();
		const result = await retain(db, undefined, bucket);
		expect(count("tedi_runtime_events")).toBe(122);
		expect(bucket.objects.size).toBe(0);
		expect(result.tables[0]).toMatchObject({
			mode: "dry_run",
			eligibleRows: 120,
			deletedRows: 0,
		});
		expect(result.eligibleBytes).toBeGreaterThan(0);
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
		const result = await retain(db, logs.db, bucket, {
			scheduledArchiveBuild: "fixture-build",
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
				cohort: { rowCount: 2 },
			});
			const bytes = bucket.objects.get(receipt!.objectKey)!;
			const rows = (await gunzipLines(bytes)).map((line) => JSON.parse(line));
			expect(rows.map((row) => [row.id, row.organization_id]).sort()).toEqual(
				ids.map((id) => [id, org]),
			);
			expect(readback).toEqual({
				status: "verified",
				sha256: createHash("sha256").update(bytes).digest("hex"),
				cohort: receipt!.cohort,
			});
		}

		const org = "fictional-other";
		const { receipt } = await readD1RetentionArchiveReceipt(
			archive,
			org,
			input,
		);
		const bytes = bucket.objects.get(receipt!.objectKey)!;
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
		expect(
			await readD1RetentionArchiveReceipt(
				archive,
				"fictional-unrelated",
				input,
			),
		).toEqual({ receipt: null, readback: null, nextCursor: null });
		expect(
			(
				await readD1RetentionArchiveReceipt(archive, org, {
					...input,
					scheduledTime: NOW.getTime() + 1,
				})
			).receipt,
		).toBeNull();
	});

	it.each([
		[0, "verified"],
		[1, "invalid_rows"],
	])(
		"verifies gzip readback with %i bytes past the 16 MiB limit as %s",
		async (extraBytes, status) => {
			const bucket = new MemoryBucket() as unknown as R2Bucket;
			const org = "fictional-lighthouse";
			const table = "audit_events";
			const row = { id: "audit-0", metadata: "é" };
			// A multibyte character makes the byte count differ from the string length.
			const size = 16 * 1024 * 1024 + extraBytes;
			row.metadata += "x".repeat(
				size - Buffer.byteLength(`${JSON.stringify(row)}\n`),
			);
			const archive = await archiveChunk(
				bucket,
				org,
				D1_RETENTION_TABLES[table]!,
				[row],
			);
			await publishArchiveReceipts(bucket, [archive], {
				runId: `cron-${NOW.getTime()}`,
				scheduledAt: NOW.toISOString(),
				build: "fixture-build",
				table,
				policy: {
					mode: "move_to_logs_db",
					keepDays: 90,
					maxRowsPerRun: 500,
					cutoff: 0,
				},
			});

			const { readback } = await readD1RetentionArchiveReceipt(bucket, org, {
				scheduledTime: NOW.getTime(),
				table,
			});
			expect(readback).toMatchObject({ status, sha256: archive.sha256 });
		},
	);

	it("archives expired rows to R2 before deleting exactly those rows", async () => {
		const logs = logsFixture();
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed([...Array.from({ length: 620 }, () => 120), 5, 2]);
		const bucket = new MemoryBucket();
		const result = await retain(db, logs.db, bucket);
		expect(result.tables[0]).toMatchObject({
			archivedRows: 620,
			deletedRows: 620,
			objects: 2,
			stoppedBy: "done",
		});
		expect(count()).toBe(2);
		expect(await archivedRows(bucket)).toHaveLength(620);
	});

	it("moves only allowlisted telemetry after 14 days", async () => {
		const { db, seed, sqlite } = fixture(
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
		const result = await retain(db, logs.db, bucket);
		expect(result.tables[0]).toMatchObject({
			movedRows: 9,
			deletedRows: 9,
			stoppedBy: "done",
		});
		expect(
			sqlite.prepare("SELECT id FROM audit_events ORDER BY rowid").all(),
		).toEqual(
			[0, 1, 2, 3, 4, 5, 15].map((index) => ({ id: `audit-${index}` })),
		);
		expect(logs.count()).toBe(9);
		expect((await archivedRows(bucket)).map((row) => row.id).sort()).toEqual(
			[6, 7, 8, 9, 10, 11, 12, 13, 14].map((index) => `audit-${index}`).sort(),
		);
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
		const result = await retain(db, logs.db, bucket);
		expect(result.tables[0]).toMatchObject({
			stoppedBy: "error",
			movedRows: 0,
			deletedRows: 0,
		});
		expect(result.tables[0]?.error).toContain("logs copy not verified");
		expect(count()).toBe(40);
		expect(bucket.objects.size).toBe(0);
	});

	it("keeps rows copied to logs until R2 confirms the archive, then resumes the move", async () => {
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 60 }, () => 120));
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		bucket.failPuts = true;
		const failed = await retain(db, logs.db, bucket);
		expect(failed.tables[0]).toMatchObject({
			stoppedBy: "error",
			deletedRows: 0,
		});
		expect(count()).toBe(60);
		expect(logs.count()).toBe(60);

		bucket.failPuts = false;
		bucket.shortPuts = true;
		const unconfirmed = await retain(db, logs.db, bucket);
		expect(unconfirmed.tables[0]).toMatchObject({
			stoppedBy: "error",
			archivedRows: 0,
			deletedRows: 0,
		});
		expect(unconfirmed.tables[0]?.error).toContain(
			"archive object not confirmed",
		);
		expect(count()).toBe(60);

		bucket.shortPuts = false;
		const resumed = await retain(db, logs.db, bucket);
		expect(resumed.tables[0]).toMatchObject({ movedRows: 60, deletedRows: 60 });
		expect(count()).toBe(0);
		expect(logs.count()).toBe(60);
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
		const result = await retain(db, logs.db, bucket);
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
		const owners = [...bucket.objects.keys()].map((key) =>
			key.split("/").slice(2, 4).join("/"),
		);
		expect(owners).toContain("tedi_usage_events/fictional-lighthouse");
		expect(owners).toContain("workflow_run_ledger/_platform");
	});

	it("reports a missing logs binding and changes nothing", async () => {
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21'), ('tedi_call_costs','copy_to_logs_db',400,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 10 }, () => 120));
		const result = await retain(db, undefined, new MemoryBucket());
		expect(result.tables.map((table) => table.problem)).toEqual([
			"logs_db_missing",
			"logs_db_missing",
		]);
		expect(count()).toBe(10);
	});

	it("refuses unsupported policies and call-cost source retirement without touching rows", async () => {
		const { db, seed, count, policy } = fixture(
			"('audit_events','delete',90,2000,'2026-10-21'), ('organizations','move_to_logs_db',90,2000,'2026-10-21'), ('tedi_call_costs','move_to_logs_db',90,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 10 }, () => 200));
		const result = await runD1Retention({ db, now: NOW });
		expect(result.tables.map((table) => table.problem)).toEqual([
			"unsupported_mode",
			"unsupported_table",
			"call_cost_source_retirement_disabled",
		]);
		expect(count()).toBe(10);
		expect(JSON.parse(policy("audit_events").report)).toMatchObject({
			problem: "unsupported_mode",
		});
	});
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
		const before = await searchAuditEvents(db, {
			organizationId: "fictional-lighthouse",
		});
		const copyReceipt = vi.fn<NonNullable<RetentionOptions["onCopyReceipt"]>>();
		const result = await retain(db, logs.db, bucket, {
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
				postgres: { before: expectedRows, after: 0 },
				logsDb: { before: 0, after: expectedRows, matching: expectedRows },
				movedRows: expectedRows,
				movedRowIndexes: "all",
			});
			const object = bucket.objects.get(receipt.archive.key)!;
			expect(createHash("sha256").update(object).digest("hex")).toBe(
				receipt.archive.sha256,
			);
			const rows = (await gunzipLines(object)).map((row) => JSON.parse(row));
			expect(rows.map((row) => row.organization_id)).toEqual(
				Array(expectedRows).fill(organizationId),
			);
		}
		// Archive writes keep PostgreSQL's fractional audit timestamps.
		expect(
			(await archivedRows(bucket)).find((row) => row.id === "audit-old")
				?.timestamp,
		).toBe("2026-06-01T00:00:00.123456+00:00");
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
			(await retain(db, logs.db, bucket)).tables.find(
				(table) => table.tableName === "tedi_call_costs",
			);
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

		bucket.failPuts = false;
		expect(await tick()).toMatchObject({ archivedRows: 1, deletedRows: 0 });
		expect(await getProviderSpendWindowTotals(db, spendWindow)).toEqual(
			spendBefore,
		);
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
			billing: { spend: spendBefore },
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
		await engine.exec(`
			INSERT INTO d1_retention_policies(table_name,mode,keep_days,max_rows_per_run,updated_at)
				VALUES ('tedi_runtime_events','move_to_logs_db',14,10,'2026-10-21');
			INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,kind,runtime_backend,payload,created_at)
				VALUES ('event','fictional-lighthouse','tedi-ada','tool.completed','custom','{"version":1}'::jsonb,'2026-07-01')`);
		const copyReceipt = vi.fn();
		const run = () =>
			retain(db, logs.db, bucket, { onCopyReceipt: copyReceipt });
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
		const archived = await archivedRows(bucket);
		expect(
			new Set(archived.map((row) => JSON.parse(row.payload).version)),
		).toEqual(new Set([1, 2]));
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
}, 30000);

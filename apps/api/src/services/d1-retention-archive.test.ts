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
import { auditMetadataRefs } from "@tedix/db/schema/audit-metadata-refs";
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
import { schemaDdl, tableDdl } from "@tedix/db/test/schema-ddl";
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
	archiveSettledOrgCallCosts,
	runD1Retention,
	withOverloadBackoff,
} from "./d1-retention-archive";
import { traceD1RetentionRow } from "./d1-retention-row-trace";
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

/** Count what reaches a D1 database: statements outside batches, and batches. */
function countCalls(d1: D1Database) {
	const calls = { statements: 0, batches: 0 };
	const batched = new WeakSet<object>();
	const prepare = d1.prepare.bind(d1);
	const batch = d1.batch.bind(d1);
	d1.prepare = (query: string) => {
		const statement = prepare(query);
		const bind = statement.bind.bind(statement);
		const counted = (target: D1PreparedStatement): D1PreparedStatement => {
			for (const method of ["all", "run", "first", "raw"] as const) {
				const original = target[method].bind(target) as (
					...args: unknown[]
				) => unknown;
				(target as unknown as Record<string, unknown>)[method] = (
					...args: unknown[]
				) => {
					if (!batched.has(target)) calls.statements += 1;
					return original(...args);
				};
			}
			return target;
		};
		statement.bind = (...values: unknown[]) => counted(bind(...values));
		return counted(statement);
	};
	d1.batch = (statements) => {
		calls.batches += 1;
		for (const statement of statements) batched.add(statement);
		return batch(statements);
	};
	return calls;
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
	it("moves compact audit identifiers safely through retries and rotation with a recoverable archive", async () => {
		const main = fixture(
			"('audit_events','move_to_logs_db',90,10000,'2026-10-21')",
		);
		const logs = logsFixture();
		const rotated = logsFixture();
		const bucket = new MemoryBucket();
		const compact = JSON.stringify({ _r: { a: "a1", c: "c1" }, n: 0 });
		const expanded = {
			n: 0,
			appId: "app-original",
			clientId: "client-original",
		};
		main.seed([120]);
		main.sqlite.prepare("UPDATE audit_events SET metadata = ?").run(compact);
		main.sqlite.exec(`INSERT INTO audit_metadata_refs VALUES
			('fictional-lighthouse','a1','app','app-original'),
			('other-tenant','a1','app','app-other'),
			('other-tenant','c1','client','client-other')`);
		const run = (logsDb = logs.db) =>
			runD1Retention({
				db: main.db,
				logsDb,
				bucket: bucket as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
			});
		const sourceSafe = () => {
			expect(main.count()).toBe(1);
			expect(
				main.sqlite.prepare("SELECT metadata FROM audit_events").get(),
			).toEqual({ metadata: compact });
			expect(bucket.objects.size).toBe(0);
		};
		try {
			// A same-ref mapping in another tenant cannot fill a missing source ref.
			expect((await run()).tables[0]?.error).toContain(
				"Missing audit metadata reference: c1",
			);
			sourceSafe();
			expect(logs.count()).toBe(0);
			main.sqlite.exec(`INSERT INTO audit_metadata_refs VALUES
				('fictional-lighthouse','c1','app','client-original')`);
			expect((await run()).tables[0]?.error).toContain(
				"Missing audit metadata reference: c1",
			);
			sourceSafe();
			main.sqlite.exec(`UPDATE audit_metadata_refs SET kind = 'client'
				WHERE organization_id = 'fictional-lighthouse' AND ref = 'c1'`);
			main.sqlite
				.prepare("UPDATE audit_events SET metadata = ?")
				.run(JSON.stringify({ _r: { a: "a1", c: "c1" }, appId: "conflict" }));
			expect((await run()).tables[0]?.error).toContain(
				"Conflicting audit metadata reference: a1",
			);
			expect(main.count()).toBe(1);
			expect(logs.count()).toBe(0);
			main.sqlite.prepare("UPDATE audit_events SET metadata = ?").run(compact);
			logs.sqlite.exec("ALTER TABLE audit_events RENAME TO unavailable");
			expect((await run()).tables[0]?.error).toContain("audit_events");
			sourceSafe();
			logs.sqlite.exec("ALTER TABLE unavailable RENAME TO audit_events");
			// A colliding destination dictionary must not influence expansion.
			logs.sqlite.exec(schemaDdl(auditMetadataRefs));
			logs.sqlite.exec(`INSERT INTO audit_metadata_refs VALUES
				('fictional-lighthouse','a1','app','destination-collision')`);
			bucket.failPuts = true;
			expect((await run()).tables[0]?.error).toContain("r2 unavailable");
			sourceSafe();
			expect(logs.count()).toBe(1);
			expect((await run()).tables[0]?.error).toContain("r2 unavailable");
			expect(logs.count()).toBe(1);
			sourceSafe();
			bucket.failPuts = false;
			// Retry into an empty, rotated store with no dictionary schema.
			const result = await run(rotated.db);
			expect(result.tables[0]).toMatchObject({
				movedRows: 1,
				deletedRows: 1,
				archivedRows: 1,
				conflictedRows: 0,
			});
			expect(result.tables[0]?.error).toBeUndefined();
			expect(main.count()).toBe(0);
			main.sqlite.exec("DROP TABLE audit_metadata_refs");
			const reader = createDbClient(main.d1);
			configureLogStore(reader, { LOGS_DB: rotated.d1, LOGS_DB_1: logs.d1 });
			const found = await searchAuditEvents(reader, {
				organizationId: "fictional-lighthouse",
			});
			expect(found.data).toHaveLength(1);
			expect(found.data[0]?.metadata).toEqual(expanded);
			expect(
				(await searchAuditEvents(reader, { organizationId: "other-tenant" }))
					.data,
			).toEqual([]);
			const [archive] = bucket.objects.values();
			const recovered = JSON.parse((await gunzipLines(archive!))[0]!);
			expect(recovered.organization_id).toBe("fictional-lighthouse");
			expect(JSON.parse(recovered.metadata)).toEqual(expanded);
			expect((await run(rotated.db)).deletedRows).toBe(0);
			expect(bucket.objects.size).toBe(1);
		} finally {
			main.sqlite.close();
			logs.sqlite.close();
			rotated.sqlite.close();
		}
	});

	it.each([
		"audit_events",
		"tedi_runtime_events",
		"kernel_runtime_events",
		"skill_run_artifacts",
		"tedi_call_costs",
		"external_agent_attributions",
	])(
		"uses only one age query per idle %s tick, without pages or estimates",
		async (table) => {
			const { db, d1, seed, seedRuntime } = fixture(
				`('${table}','${table === "tedi_call_costs" ? "copy_to_logs_db" : "move_to_logs_db"}',400,10000,'2026-10-21')`,
			);
			seed(Array.from({ length: 2000 }, () => 1));
			seedRuntime(Array.from({ length: 2000 }, () => 1));
			const queries: string[] = [];
			const prepare = d1.prepare.bind(d1);
			d1.prepare = (query) => {
				queries.push(query);
				return prepare(query);
			};
			for (let tick = 0; tick < 2; tick++) {
				queries.length = 0;
				const result = await runD1Retention({
					db,
					logsDb: logsFixture().db,
					bucket: new MemoryBucket() as unknown as R2Bucket,
					now: NOW,
					pagePauseMs: 0,
				});
				expect(result.tables[0]).toMatchObject({
					stoppedBy: "done",
					eligibleRows: 0,
					eligibleBytes: 0,
					deletedRows: 0,
					scanAfter: null,
					timings: { pages: 0, estimateMs: 0 },
				});
				const dataReads = queries.filter(
					(query) =>
						/^select/i.test(query) &&
						!query.includes('"d1_retention_policies"'),
				);
				expect(dataReads).toHaveLength(1);
				expect(dataReads[0]).toContain('select 1 as "found"');
				expect(dataReads[0]).toContain("limit ?");
			}
		},
	);

	it("gives a backlog between idle policies most of the tick", async () => {
		const { db, d1, sqlite, seed, seedRuntime } = fixture(
			"('audit_events','move_to_logs_db',90,50000,'2026-10-21'), ('external_agent_attributions','move_to_logs_db',30,50000,'2026-10-21'), ('tedi_call_costs','copy_to_logs_db',400,50000,'2026-10-21'), ('tedi_runtime_events','move_to_logs_db',14,50000,'2026-10-21')",
		);
		seed(Array.from({ length: 2000 }, () => 1));
		seedRuntime(Array.from({ length: 20000 }, () => 1));
		sqlite.exec(`INSERT INTO external_agent_attributions(id, organization_id, principal_id, session_id, target_type, target_id, role, occurred_at)
			SELECT id, organization_id, 'agent-ada', 'session-ada', 'mcp_execution', id, 'executor', '2026-08-01' FROM tedi_runtime_events`);
		const logs = logsFixture();
		let clock = 0;
		const mocked = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const prepare = d1.prepare.bind(d1);
		d1.prepare = (query) => {
			if (query.includes('select 1 as "found"')) clock += 1;
			else if (query.includes("__rowid")) clock += 2;
			else if (/^delete/i.test(query)) clock += 3;
			return prepare(query);
		};
		try {
			const result = await runD1Retention({
				db,
				logsDb: logs.db,
				bucket: new MemoryBucket() as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
				timeBudgetMs: 100,
			});
			const backlog = result.tables[1]!;
			// Four-way allocation would leave this middle policy about 33ms.
			// Probing all policies first gives it 96ms, enough for 19 pages.
			expect(backlog.movedRows).toBeGreaterThanOrEqual(9000);
			expect(backlog.stoppedBy).toBe("time_budget");
			expect(backlog.archivedRows).toBe(backlog.deletedRows);
			expect(logs.count("external_agent_attributions")).toBe(backlog.movedRows);
			for (const idle of result.tables.filter((table) => table !== backlog)) {
				expect(idle).toMatchObject({
					eligibleRows: 0,
					stoppedBy: "done",
					timings: { pages: 0, readMs: 1, estimateMs: 0 },
				});
			}
		} finally {
			mocked.mockRestore();
			d1.prepare = prepare;
		}
	});

	it("bounds a slow dry-run estimate so the next ledger still moves", async () => {
		const { db, d1, sqlite, seedRuntime, count } = fixture(
			"('kernel_runtime_events','dry_run',14,10000,'2026-10-21'), ('tedi_runtime_events','move_to_logs_db',14,10000,'2026-10-21')",
		);
		seedRuntime(Array.from({ length: 5000 }, () => 30));
		sqlite.exec(
			"INSERT INTO kernel_runtime_events(id, organization_id, kind, conversation_id, created_at) SELECT id, organization_id, kind, 'conversation-ada', created_at FROM tedi_runtime_events",
		);
		const logs = logsFixture();
		let clock = 0;
		const mocked = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const prepare = d1.prepare.bind(d1);
		d1.prepare = (query) => {
			clock += 5;
			return prepare(query);
		};
		try {
			const result = await runD1Retention({
				db,
				logsDb: logs.db,
				bucket: new MemoryBucket() as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
				timeBudgetMs: 120,
			});
			expect(result.tables[0]).toMatchObject({
				mode: "dry_run",
				stoppedBy: "time_budget",
				eligibleRows: null,
				eligibleBytes: null,
				deletedRows: 0,
			});
			expect(result.tables[0]?.error).toBeUndefined();
			expect(result.tables[0]?.timings.estimateMs).toBeGreaterThan(0);
			expect(count("kernel_runtime_events")).toBe(5000);
			expect(result.tables[1]?.movedRows).toBeGreaterThan(0);
			expect(logs.count("tedi_runtime_events")).toBe(result.movedRows);
		} finally {
			mocked.mockRestore();
		}
	});

	it.each([1, 120])(
		"gives runtime ledgers a processing turn when audit rows are %i days old",
		async (auditAge) => {
			const { db, d1, seed, seedRuntime, sqlite, count, policy } = fixture(
				"('audit_events','move_to_logs_db',90,10000,'2026-10-21'), ('kernel_runtime_events','move_to_logs_db',14,10000,'2026-10-21'), ('skill_run_artifacts','dry_run',14,10000,'2026-10-21'), ('tedi_runtime_events','move_to_logs_db',14,10000,'2026-10-21')",
			);
			seed(Array.from({ length: 5000 }, () => auditAge));
			seedRuntime([...Array.from({ length: 5000 }, () => 30), 1]);
			sqlite.exec(`INSERT INTO kernel_runtime_events(id, organization_id, kind, conversation_id, payload, created_at)
			SELECT id, organization_id, kind, 'conversation-ada', payload, created_at FROM tedi_runtime_events`);
			const logs = logsFixture();
			const bucket = new MemoryBucket();
			let clock = 0;
			const mocked = vi.spyOn(Date, "now").mockImplementation(() => clock);
			const prepare = d1.prepare.bind(d1);
			d1.prepare = (query) => {
				// Each page read takes 2ms; estimates and report writes are slower.
				if (query.startsWith("SELECT") && query.includes("__rowid")) clock += 2;
				else clock += 5;
				return prepare(query);
			};
			try {
				const result = await runD1Retention({
					db,
					logsDb: logs.db,
					bucket: bucket as unknown as R2Bucket,
					now: NOW,
					pagePauseMs: 0,
					timeBudgetMs: 120,
				});
				for (const table of result.tables) {
					expect(table.problem).toBeNull();
					expect(table.error).toBeUndefined();
					if (table.mode === "dry_run") {
						expect(table.timings.estimateMs).toBe(0);
						expect(table.eligibleRows).toBe(0);
						expect(table.stoppedBy).toBe("done");
						continue;
					}
					if (table.tableName !== "audit_events" || auditAge === 120) {
						expect(table.timings.pages).toBeGreaterThan(0);
						expect(table.movedRows).toBeGreaterThan(0);
						expect(logs.count(table.tableName)).toBe(table.movedRows);
					} else {
						expect(table.timings.pages).toBe(0);
						expect(table.deletedRows).toBe(0);
						expect(count()).toBe(5000);
					}
				}
				expect(result.tables.map((table) => table.eligibleRows)).toEqual([
					auditAge === 1 ? 0 : null,
					null,
					0,
					null,
				]);
				expect(result.eligibleBytes).toBeNull();
				expect(JSON.parse(policy("audit_events").report).eligibleRows).toBe(
					auditAge === 1 ? 0 : null,
				);
				expect(count("tedi_runtime_events")).toBeGreaterThan(0);
				const archived = (
					await Promise.all([...bucket.objects.values()].map(gunzipLines))
				)
					.flat()
					.map((line) => JSON.parse(line));
				expect(archived.length).toBe(result.archivedRows);
				expect(
					archived
						.filter((row) => "created_at" in row)
						.every((row) => row.created_at < "2026-10-07"),
				).toBe(true);
			} finally {
				mocked.mockRestore();
			}
		},
	);

	it("skips a newer row and drains later expired rowids over repeated ticks", async () => {
		const { db, seed, sqlite } = fixture(
			`('audit_events','move_to_logs_db',30,2,'2026-10-21')`,
		);
		seed([120, 1, 120, 120]);
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		const tick = () =>
			runD1Retention({
				db,
				logsDb: logs.db,
				bucket: bucket as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
			});
		const first = await tick();
		const second = await tick();
		const third = await tick();
		expect([first.deletedRows, second.deletedRows, third.deletedRows]).toEqual([
			2, 1, 0,
		]);
		expect(
			sqlite.prepare("SELECT id FROM audit_events ORDER BY rowid").all(),
		).toEqual([{ id: "audit-1" }]);
		const archived = (
			await Promise.all([...bucket.objects.values()].map(gunzipLines))
		)
			.flat()
			.map((line) => JSON.parse(line).id);
		expect(archived.sort()).toEqual(["audit-0", "audit-2", "audit-3"]);
		expect(logs.count()).toBe(3);
	});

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

	it("skips pinned pages, moves a later artifact and persists the reference count", async () => {
		const { db, sqlite, count, policy } = fixture(
			"('skill_run_artifacts','move_to_logs_db',14,1,'2026-10-21')",
		);
		for (const id of ["pinned", "registry", "z-free"]) {
			sqlite
				.prepare(`INSERT INTO skill_runs
				(id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, completed_at)
				VALUES (?, 'fictional-lighthouse', 'skill-example', 'tedi-ada', ?, 'production', 'completed', '2026-07-01')`)
				.run(id, id);
			sqlite
				.prepare(`INSERT INTO skill_run_artifacts (id, run_id, path, content_r2_key, created_at)
				VALUES (?, ?, 'result.json', ?, '2026-07-01')`)
				.run(id, id, `${id}/bodies/${id}`);
		}
		sqlite.exec(`INSERT INTO memory_facts (id, organization_id, content, fact_type, source)
			VALUES ('fact', 'fictional-lighthouse', 'provenance', 'observation', 'skill://runs/pinned');
			INSERT INTO tedi_artifacts (id, organization_id, tedi_id, run_id, kind, name, created_at)
			VALUES ('registered', 'fictional-lighthouse', 'tedi-ada', 'registry', 'file', 'result', '2026-07-01');
			INSERT INTO work_evidence (id, work_item_id, org_id, claim_key, kind, uri, submitted_by_type, submitted_by_id, submitted_at)
			VALUES ('evidence', 'work-example', 'fictional-lighthouse', 'result', 'artifact', 'artifact://registered', 'user', 'user-example', '2026-10-01')`);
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
			referencedRows: 2,
			movedRows: 1,
			deletedRows: 1,
			stoppedBy: "row_cap",
		});
		expect(JSON.parse(policy("skill_run_artifacts").report)).toMatchObject({
			referencedRows: 2,
		});
		expect(count("skill_run_artifacts")).toBe(2);
		expect(
			logs.sqlite.prepare("SELECT id FROM skill_run_artifacts").all(),
		).toEqual([{ id: "z-free" }]);
		expect(bucket.puts).toBe(1);
	});

	it("retains an artifact repinned during archiving and reports it as skipped", async () => {
		const { db, sqlite, count } = fixture(
			"('skill_run_artifacts','move_to_logs_db',14,1,'2026-10-21')",
		);
		sqlite.exec(`INSERT INTO skill_runs
			(id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment, status, completed_at)
			VALUES ('late', 'fictional-lighthouse', 'skill-example', 'tedi-ada', 'late', 'production', 'completed', '2026-07-01');
			INSERT INTO skill_run_artifacts (id, run_id, path, created_at)
			VALUES ('late', 'late', 'result.json', '2026-07-01')`);
		const bucket = new MemoryBucket();
		const put = bucket.put.bind(bucket);
		bucket.put = async (key, value, options) => {
			sqlite.exec(`INSERT INTO memory_facts (id, organization_id, content, fact_type, source)
				VALUES ('late-fact', 'fictional-lighthouse', 'provenance', 'observation', 'skill://runs/late')`);
			return put(key, value, options);
		};
		const logs = logsFixture();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			deletedRows: 0,
			movedRows: 0,
			skippedRows: 1,
		});
		expect(result.tables[0]?.error).toBeUndefined();
		expect(count("skill_run_artifacts")).toBe(1);
	});

	it("moves a later table's expired head before an earlier table sweeps retained rows", async () => {
		const { db, d1, seed, seedRuntime, count, policy } = fixture(
			"('audit_events','move_to_logs_db',30,100000,'2026-10-21'), ('tedi_runtime_events','move_to_logs_db',14,100000,'2026-10-21')",
		);
		// Audit holds only retained rows, so its sweep finds nothing to move;
		// the runtime ledger holds 20 expired pages.
		seed(Array.from({ length: 5000 }, () => 1));
		seedRuntime(Array.from({ length: 10_000 }, () => 30));
		const logs = logsFixture();
		let clock = 0;
		const mocked = vi.spyOn(Date, "now").mockImplementation(() => clock);
		const prepare = d1.prepare.bind(d1);
		d1.prepare = (query) => {
			// Each page read takes 2ms; the budget fits about 20 page reads.
			if (query.startsWith("SELECT") && query.includes("__rowid")) clock += 2;
			return prepare(query);
		};
		try {
			const result = await runD1Retention({
				db,
				logsDb: logs.db,
				bucket: new MemoryBucket() as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
				timeBudgetMs: 40,
			});
			const [audit, runtime] = result.tables;
			// An equal split would have left the runtime ledger about 20ms
			// (5,000 rows) after the audit sweep spent its half.
			expect(runtime?.movedRows).toBeGreaterThanOrEqual(8000);
			expect(logs.count("tedi_runtime_events")).toBe(runtime?.movedRows);
			expect(audit).toMatchObject({
				deletedRows: 0,
				stoppedBy: "done",
				eligibleRows: 0,
			});
			expect(audit?.timings.pages).toBe(0);
			expect(count()).toBe(5000);
			expect(JSON.parse(policy("audit_events").report).scanAfter).toBeNull();
		} finally {
			mocked.mockRestore();
			d1.prepare = prepare;
		}
	});

	it("skips an entire scan window of retained rows and keeps invalid timestamps", async () => {
		const logs = logsFixture();
		const { db, seedRuntime, sqlite, count } = fixture(
			"('tedi_runtime_events','move_to_logs_db',14,2000,'2026-10-21')",
		);
		seedRuntime([...Array.from({ length: 501 }, () => 1), 90, 90]);
		sqlite
			.prepare(
				"UPDATE tedi_runtime_events SET created_at = '0000-invalid' WHERE id = 'runtime-501'",
			)
			.run();
		const bucket = new MemoryBucket();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			archivedRows: 1,
			deletedRows: 1,
			stoppedBy: "done",
		});
		expect(count("tedi_runtime_events")).toBe(502);
		const archived = await gunzipLines(
			[...bucket.objects.values()][0] as Uint8Array,
		);
		expect(archived.map((line) => JSON.parse(line).id)).toEqual([
			"runtime-502",
		]);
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

	it("respects the per-run row cap", async () => {
		const logs = logsFixture();
		const { db, seed, count } = fixture(
			"('audit_events','move_to_logs_db',30,120,'2026-10-21')",
		);
		seed(Array.from({ length: 300 }, () => 120));
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: new MemoryBucket() as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			deletedRows: 120,
			stoppedBy: "row_cap",
		});
		expect(count()).toBe(180);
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

	it("rechecks telemetry action and age after copying and archiving", async () => {
		const { db, seed, sqlite } = fixture(
			"('audit_events','move_to_logs_db',90,2000,'2026-10-21')",
		);
		seed([30, 30]);
		sqlite.exec("UPDATE audit_events SET action = 'mcp.tool.execute'");
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		const put = bucket.put.bind(bucket);
		bucket.put = async (key, value, options) => {
			sqlite.exec(
				"UPDATE audit_events SET action = 'payment.captured' WHERE id = 'audit-0'",
			);
			sqlite
				.prepare("UPDATE audit_events SET timestamp = ? WHERE id = 'audit-1'")
				.run(Math.floor(NOW.getTime() / 1000) - 14 * DAY);
			return put(key, value, options);
		};
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.deletedRows).toBe(0);
		expect(
			sqlite.prepare("SELECT id FROM audit_events ORDER BY id").all(),
		).toEqual([{ id: "audit-0" }, { id: "audit-1" }]);
		expect(logs.count()).toBe(2);
	});

	it("moves expired rows into the logs database, verifies them, archives, then deletes", async () => {
		const { db, seed, count, policy } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed([...Array.from({ length: 620 }, () => 120), 5, 2]);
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
			mode: "move_to_logs_db",
			movedRows: 620,
			archivedRows: 620,
			deletedRows: 620,
			objects: 2,
			stoppedBy: "done",
		});
		expect(count()).toBe(2);
		expect(logs.count()).toBe(620);
		const copied = logs.sqlite
			.prepare(
				"SELECT id, organization_id, metadata, timestamp FROM audit_events WHERE id = 'audit-7'",
			)
			.get();
		expect(copied).toEqual({
			id: "audit-7",
			organization_id: "fictional-lighthouse",
			metadata: JSON.stringify({ n: 7 }),
			timestamp: Math.floor(NOW.getTime() / 1000) - 120 * DAY,
		});
		expect(bucket.objects.size).toBe(2);
		expect(JSON.parse(policy("audit_events").report)).toMatchObject({
			movedRows: 620,
			deletedRows: 620,
		});
	});

	it("moves wide runtime rows within the bound-parameter cap", async () => {
		const { db, seedRuntime, count } = fixture(
			"('tedi_runtime_events','move_to_logs_db',14,2000,'2026-10-21')",
		);
		seedRuntime([...Array.from({ length: 130 }, () => 40), 1]);
		const logs = logsFixture();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: new MemoryBucket() as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			movedRows: 130,
			stoppedBy: "done",
		});
		expect(count("tedi_runtime_events")).toBe(1);
		expect(logs.count("tedi_runtime_events")).toBe(130);
		expect(
			logs.sqlite
				.prepare(
					"SELECT payload FROM tedi_runtime_events WHERE id = 'runtime-3'",
				)
				.get(),
		).toEqual({ payload: JSON.stringify({ n: 3, body: "x".repeat(64) }) });
	});

	it("archives a runtime event whose encoded IDs exceed the R2 key limit", async () => {
		const { db, sqlite, seedRuntime, count } = fixture(
			"('tedi_runtime_events','move_to_logs_db',14,10,'2026-10-21')",
		);
		seedRuntime([40]);
		const id = `runtime:${"bridge:".repeat(75)}completed`;
		sqlite
			.prepare("UPDATE tedi_runtime_events SET id = ? WHERE id = 'runtime-0'")
			.run(id);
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
			stoppedBy: "done",
			archivedRows: 1,
			movedRows: 1,
			deletedRows: 1,
		});
		expect(count("tedi_runtime_events")).toBe(0);
		expect(
			logs.sqlite.prepare("SELECT id FROM tedi_runtime_events").get(),
		).toEqual({ id });
		expect(bucket.objects.size).toBe(1);
		const [key, bytes] = [...bucket.objects][0]!;
		const digest = createHash("sha256").update(bytes).digest("hex");
		expect(key).toBe(
			`${D1_ARCHIVE_PREFIX}tedi_runtime_events/fictional-lighthouse/2026-09-11/sha256-${digest}.ndjson.gz`,
		);
		const [line] = await gunzipLines(bytes);
		expect(JSON.parse(line!)).toMatchObject({ id });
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

	it("archives a source row whose logs id holds a divergent earlier copy and never rewrites it", async () => {
		const { db, seed, count, policy } = fixture(
			"('audit_events','move_to_logs_db',30,2000,'2026-10-21')",
		);
		seed(Array.from({ length: 10 }, () => 120));
		const logs = logsFixture();
		// An earlier copy that a main-side writer changed after the copy
		// (e.g. the kernel event metadata stamp).
		const stale = JSON.stringify({ n: 3, stale: true });
		logs.sqlite
			.prepare(
				"INSERT INTO audit_events(id, organization_id, actor_id, actor_type, action, resource_type, metadata, timestamp) VALUES(?,?,?,?,?,?,?,?)",
			)
			.run(
				"audit-3",
				"fictional-lighthouse",
				"user-ada",
				"user",
				"security.review",
				"mcp_tool",
				stale,
				Math.floor(NOW.getTime() / 1000) - 120 * DAY,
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
			stoppedBy: "done",
			conflictedRows: 1,
			movedRows: 9,
			archivedRows: 10,
			deletedRows: 10,
			conflicts: [{ id: "audit-3", columns: ["metadata"] }],
		});
		expect(count()).toBe(0);
		// The earlier copy is left exactly as retention found it.
		expect(
			logs.sqlite
				.prepare("SELECT metadata FROM audit_events WHERE id = 'audit-3'")
				.get(),
		).toEqual({ metadata: stale });
		// The source version survives in the archive.
		const archived = (
			await gunzipLines([...bucket.objects.values()][0] as Uint8Array)
		).map((line) => JSON.parse(line));
		expect(archived.find((row) => row.id === "audit-3")).toMatchObject({
			metadata: JSON.stringify({ n: 3 }),
		});
		expect(JSON.parse(policy("audit_events").report)).toMatchObject({
			conflictedRows: 1,
			conflicts: [{ id: "audit-3", columns: ["metadata"] }],
		});
	});

	it("moves a page in one read, one logs batch, one archive write and one delete", async () => {
		const { db, d1, seed, count, policy } = fixture(
			"('audit_events','move_to_logs_db',30,10000,'2026-10-21')",
		);
		seed([...Array.from({ length: 1200 }, () => 120), 1]);
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		const main = countCalls(d1);
		const ageProbe = vi.spyOn(d1, "prepare");
		const logsCalls = countCalls(logs.d1);
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			movedRows: 1200,
			deletedRows: 1200,
			objects: 3,
			stoppedBy: "done",
			scanAfter: null,
		});
		expect(count()).toBe(1);
		expect(logs.count()).toBe(1200);
		// Three pages: one logs batch (copy + read-back) and one archive each.
		expect(logsCalls).toEqual({ statements: 0, batches: 3 });
		expect(bucket.puts).toBe(3);
		// Main: three page reads and three delete batches, plus the backlog
		// estimate (about eight point reads) and the policy bookkeeping; the
		// old 50-row pages took ten reads per page alone.
		expect(main.batches).toBe(3);
		const probes = ageProbe.mock.calls.filter(([query]) =>
			query.includes('select 1 as "found"'),
		);
		// The initial probe admits work; the final probe confirms no backlog remains.
		expect(probes).toHaveLength(2);
		expect(main.statements - probes.length).toBeLessThanOrEqual(15);
		const report = JSON.parse(policy("audit_events").report);
		expect(report.timings).toMatchObject({ pages: 3 });
		expect(report.eligibleRows).toBe(0);
	});

	it("preserves both archived payloads when a concurrent update and a lost PUT response are replayed", async () => {
		const { db, sqlite, seedRuntime, count } = fixture(
			"('tedi_runtime_events','move_to_logs_db',14,10,'2026-10-21')",
		);
		seedRuntime([120]);
		const logs = logsFixture();
		const bucket = new MemoryBucket();
		const put = bucket.put.bind(bucket);
		const update = JSON.stringify({ edited: true });
		vi.spyOn(bucket, "put")
			.mockImplementationOnce(async (...args) => {
				const receipt = await put(...args);
				sqlite
					.prepare(
						"UPDATE tedi_runtime_events SET payload = ? WHERE id = 'runtime-0'",
					)
					.run(update);
				return receipt;
			})
			.mockImplementationOnce(async (...args) => {
				await put(...args);
				throw new Error("lost PUT response");
			});
		const run = () =>
			runD1Retention({
				db,
				logsDb: logs.db,
				bucket: bucket as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
			});
		const first = await run();
		expect(first.tables[0]).toMatchObject({ deletedRows: 0, skippedRows: 1 });
		expect(
			sqlite.prepare("SELECT payload FROM tedi_runtime_events").get(),
		).toEqual({ payload: update });

		const interrupted = await run();
		expect(interrupted.tables[0]).toMatchObject({
			stoppedBy: "error",
			deletedRows: 0,
		});
		expect(count("tedi_runtime_events")).toBe(1);
		expect(bucket.objects.size).toBe(2);
		const archivedPayloads = [];
		for (const [key, bytes] of bucket.objects) {
			const digest = createHash("sha256").update(bytes).digest("hex");
			expect(key).toMatch(new RegExp(digest + "\\.ndjson\\.gz$"));
			expect(bucket.metadata.get(key)).toMatchObject({
				organizationId: "fictional-lighthouse",
				rows: "1",
			});
			const [line] = await gunzipLines(bytes);
			archivedPayloads.push(JSON.parse(line!).payload);
		}
		expect(archivedPayloads).toEqual([
			JSON.stringify({ n: 0, body: "x".repeat(64) }),
			update,
		]);

		const replay = await run();
		expect(replay.tables[0]).toMatchObject({
			conflictedRows: 1,
			deletedRows: 1,
		});
		expect(count("tedi_runtime_events")).toBe(0);
		expect(bucket.objects.size).toBe(2);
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

	it("keeps moved head pages and retries a failed later page on the next tick", async () => {
		const { db, seed, count, policy } = fixture(
			"('audit_events','move_to_logs_db',30,10000,'2026-10-21')",
		);
		seed(Array.from({ length: 700 }, () => 120));
		const logs = logsFixture();
		// The second page's copy loses a row, so it never verifies.
		logs.sqlite.exec(
			"CREATE TRIGGER lose_row AFTER INSERT ON audit_events WHEN NEW.id = 'audit-650' BEGIN DELETE FROM audit_events WHERE id = NEW.id; END;",
		);
		const bucket = new MemoryBucket();
		const result = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		// Head pages never move the sweep cursor; the next head pass starts at
		// the oldest remaining row anyway.
		expect(result.tables[0]).toMatchObject({
			stoppedBy: "error",
			movedRows: 500,
			deletedRows: 500,
			scanAfter: null,
		});
		expect(count()).toBe(200);
		expect(JSON.parse(policy("audit_events").report).scanAfter).toBeNull();
		expect(bucket.objects.size).toBe(1);
		logs.sqlite.exec("DROP TRIGGER lose_row");
		const retry = await runD1Retention({
			db,
			logsDb: logs.db,
			bucket: bucket as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(retry.tables[0]).toMatchObject({
			stoppedBy: "done",
			movedRows: 200,
		});
		expect(count()).toBe(0);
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

	it("moves finished cron runs and old request events, keeps running runs", async () => {
		const { db, sqlite, count } = fixture(
			"('platform_cron_executions','move_to_logs_db',90,5000,'2026-10-21'), ('kernel_request_events','move_to_logs_db',30,5000,'2026-10-21')",
		);
		sqlite.exec(`INSERT INTO platform_cron_executions(id, schedule_id, cron, scheduled_at, started_at, status, affected_row_counts, created_at) VALUES
			('cron-done','sweep','* * * * *','2024-01-01T00:00:00Z','2024-01-01T00:00:00Z','success','{}','2024-01-01 00:00:00'),
			('cron-running','sweep','* * * * *','2024-01-02T00:00:00Z','2024-01-02T00:00:00Z','running','{}','2024-01-02 00:00:00'),
			('cron-new','sweep','* * * * *','2026-10-20T00:00:00Z','2026-10-20T00:00:00Z','success','{}','2026-10-20 00:00:00');
			INSERT INTO kernel_request_events(id, organization_id, owner_user_id, request_id, version, snapshot, created_at) VALUES
			('event-old','fictional-lighthouse','user','request',1,'{}','2024-01-01T00:00:00Z'),
			('event-new','fictional-lighthouse','user','request',2,'{}','2026-10-20T00:00:00Z');`);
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
			["kernel_request_events", 1, undefined],
			["platform_cron_executions", 1, undefined],
		]);
		expect(count("platform_cron_executions")).toBe(2);
		expect(logs.count("platform_cron_executions")).toBe(1);
		expect(count("kernel_request_events")).toBe(1);
		expect(logs.count("kernel_request_events")).toBe(1);
		expect(
			[...bucket.objects.keys()].some((key) =>
				key.startsWith("d1-archive/v1/platform_cron_executions/_platform/"),
			),
		).toBe(true);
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

	it("runs a window below the table floor at the floor and says so", async () => {
		const { db, seed, count, policy } = fixture(
			"('audit_events','move_to_logs_db',14,10000,'2026-10-21')",
		);
		seed([...Array.from({ length: 30 }, () => 100), 50, 50, 50]);
		const result = await runD1Retention({
			db,
			logsDb: logsFixture().db,
			bucket: new MemoryBucket() as unknown as R2Bucket,
			now: NOW,
			pagePauseMs: 0,
		});
		expect(result.tables[0]).toMatchObject({
			problem: null,
			movedRows: 30,
			stoppedBy: "done",
		});
		expect(count()).toBe(3);
		expect(JSON.parse(policy("audit_events").report)).toMatchObject({
			keepDays: 90,
			keepDaysRow: 14,
			movedRows: 30,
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

describe("withOverloadBackoff", () => {
	it("retries an overloaded statement with increasing waits, then succeeds", async () => {
		const waits: number[] = [];
		let calls = 0;
		const value = await withOverloadBackoff(
			async () => {
				calls += 1;
				if (calls < 3) throw new Error("D1_ERROR: D1 DB is overloaded");
				return "ok";
			},
			Date.now() + 60_000,
			async (ms) => {
				waits.push(ms);
			},
		);
		expect(value).toBe("ok");
		expect(waits).toEqual([500, 1000]);
	});

	it("does not retry other errors or past the deadline", async () => {
		await expect(
			withOverloadBackoff(
				async () => {
					throw new Error("D1_ERROR: no such table");
				},
				Date.now() + 60_000,
				async () => {},
			),
		).rejects.toThrow("no such table");
		let calls = 0;
		await expect(
			withOverloadBackoff(
				async () => {
					calls += 1;
					throw new Error("D1_ERROR: D1 DB is overloaded");
				},
				Date.now() + 100,
				async () => {},
			),
		).rejects.toThrow("overloaded");
		expect(calls).toBe(1);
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

it("moves Postgres kernel request events past the keep window and stays idle after", async () => {
	const pg = await postgresFixture();
	const logs = logsFixture();
	const bucket = new MemoryBucket();
	try {
		const { db, engine } = pg;
		await engine.exec(`
			INSERT INTO kernel_requests(id,organization_id,owner_user_id,source_kind,source_id,version,snapshot,next_owner,next_action,last_event_id,created_at,updated_at)
				VALUES ('req-pg','fictional-lighthouse','user-ada','home','src-1',4,'{"state":"reported"}'::jsonb,'o','a','evt-4','2026-09-01T00:00:00Z','2026-09-01T00:00:00Z');
			INSERT INTO kernel_request_events(id,organization_id,owner_user_id,request_id,version,snapshot,created_at)
				SELECT 'evt-' || n,'fictional-lighthouse','user-ada','req-pg',n,'{"state":"reported"}'::jsonb,'2026-09-01T00:00:00.000Z'
				FROM generate_series(1,3) n;
			INSERT INTO kernel_request_events(id,organization_id,owner_user_id,request_id,version,snapshot,created_at)
				VALUES ('evt-4','fictional-lighthouse','user-ada','req-pg',4,'{"state":"reported"}'::jsonb,'2026-10-20T00:00:00.000Z');
			INSERT INTO d1_retention_policies(table_name,mode,keep_days,max_rows_per_run,updated_at)
				VALUES ('kernel_request_events','move_to_logs_db',30,5000,'2026-10-21');
		`);
		const run = () =>
			runD1Retention({
				db,
				logsDb: logs.db,
				bucket: bucket as unknown as R2Bucket,
				now: NOW,
				pagePauseMs: 0,
			});
		expect((await run()).tables[0]).toMatchObject({
			archivedRows: 3,
			movedRows: 3,
			deletedRows: 3,
			skippedRows: 0,
			conflictedRows: 0,
		});
		expect(logs.count("kernel_request_events")).toBe(3);
		expect(
			(
				await engine.query<{ n: number }>(
					"SELECT count(*)::int AS n FROM kernel_request_events",
				)
			).rows[0]!.n,
		).toBe(1);
		// A second tick must not re-archive the moved rows.
		const again = (await run()).tables[0];
		expect(again).toMatchObject({
			archivedRows: 0,
			movedRows: 0,
			deletedRows: 0,
			skippedRows: 0,
		});
		expect(again?.timings.pages).toBe(0);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
}, 30000);

it("traces one allowed Postgres row through copy, archive, tenant history and removal", async () => {
	const pg = await postgresFixture();
	const logs = logsFixture();
	const bucket = new MemoryBucket();
	const archive = bucket as unknown as R2Bucket;
	try {
		const { db, engine } = pg;
		await engine.exec(`
   INSERT INTO d1_retention_policies(table_name,mode,keep_days,max_rows_per_run,updated_at)
    VALUES ('audit_events','move_to_logs_db',90,10000,'2026-10-21');
   INSERT INTO audit_events(id,organization_id,actor_id,actor_type,action,resource_type,metadata,timestamp) VALUES
    ('audit-old','fictional-lighthouse','user-ada','user','security.review','work_item','{"ok":true}','2026-06-01T00:00:00Z'),
    ('audit-sibling','fictional-lighthouse','user-ada','user','security.review','work_item','{}','2026-06-01T00:00:00Z'),
    ('audit-retained','fictional-lighthouse','user-ada','user','security.review','work_item','{}','2026-09-21T00:00:00Z');
  `);
		configureLogStore(db, { LOGS_DB: logs.d1 }, [], postgresClientView(db));
		const history = async () =>
			(
				await searchAuditEvents(db, { organizationId: "fictional-lighthouse" })
			).data.map((event) => event.id);
		const before = await history();
		const trace = (
			rowId: string,
			dryRun: boolean,
			correlationId = "trace-fixture-0001",
		) =>
			traceD1RetentionRow({
				db,
				logsDb: logs.db,
				bucket: archive,
				input: {
					table: "audit_events",
					organizationId: "fictional-lighthouse",
					rowId,
					correlationId,
					dryRun,
				},
				now: NOW,
				build: "fixture-build",
			});

		expect((await trace("audit-retained", false)).refusal).toBe("not_expired");
		expect(
			(
				await traceD1RetentionRow({
					db,
					logsDb: logs.db,
					bucket: archive,
					input: {
						table: "audit_events",
						organizationId: "fictional-harbor",
						rowId: "audit-old",
						correlationId: "trace-fixture-0001",
						dryRun: false,
					},
					now: NOW,
					build: null,
				})
			).refusal,
		).toBe("other_organization");
		expect(await trace("audit-old", true)).toMatchObject({
			outcome: "planned",
			coreStore: "postgres",
			receiptKey: null,
		});
		expect([logs.count(), bucket.objects.size]).toEqual([0, 0]);

		const receipt = await trace("audit-old", false);
		expect(receipt).toMatchObject({
			correlationId: "trace-fixture-0001",
			outcome: "traced",
			stoppedAt: null,
			error: null,
			coreStore: "postgres",
			steps: {
				logsCopy: { presentBefore: false, status: "verified" },
				archive: { readback: "verified" },
				historicalRead: { logsDb: "matching" },
				sourceRemoval: { deleted: true, core: "absent" },
			},
		});
		// Only the traced row left Postgres; the merged tenant history is unchanged.
		expect(
			(
				await engine.query<{ id: string }>(
					"SELECT id FROM audit_events ORDER BY id",
				)
			).rows.map((row) => row.id),
		).toEqual(["audit-retained", "audit-sibling"]);
		expect(logs.count()).toBe(1);
		expect(await history()).toEqual(before);
		const object = bucket.objects.get(receipt.steps.archive!.key)!;
		expect(createHash("sha256").update(object).digest("hex")).toBe(
			receipt.steps.archive!.sha256,
		);
		expect(bucket.metadata.get(receipt.steps.archive!.key)).toMatchObject({
			correlationId: "trace-fixture-0001",
		});
		const stored = JSON.parse(
			new TextDecoder().decode(bucket.objects.get(receipt.receiptKey!)),
		);
		expect(stored).toEqual(receipt);
		expect(receipt.receiptKey).toBe(
			"d1-archive-receipts/v1/audit_events/fictional-lighthouse/trace-fixture-0001/row-trace.json",
		);
		await expect(trace("audit-sibling", false)).rejects.toThrow(
			"already has a trace receipt",
		);
		expect(await trace("audit-old", false, "trace-fixture-0002")).toMatchObject(
			{ refusal: "row_not_found", receiptKey: null },
		);
	} finally {
		logs.sqlite.close();
		await pg.close();
	}
}, 30000);

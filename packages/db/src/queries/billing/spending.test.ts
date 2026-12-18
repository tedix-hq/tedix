/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { DYNAMIC_WORKER_PROVIDER } from "@tedix/api-contract/utils/credit-pricing";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { jsonParameter } from "../../core-store/dialect";
import { billingCreditConsumptions } from "../../schema/billing-credits";
import {
	billingUsageCharges,
	billingUsageReservations,
} from "../../schema/billing-usage";
import { createD1Facade } from "../../test/d1-facade";
import {
	createMigratedPGlite,
	createPGliteFacade,
} from "../../test/pglite-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { sumRunCredits, sumRunCreditsByRun } from "./spending";

const from = "2026-10-01T00:00:00.000Z";
const to = "2026-11-01T00:00:00.000Z";

function d1Fixture(onPrepare?: (query: string) => void) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			{ expressionIndexes: true },
			billingUsageReservations,
			billingUsageCharges,
			billingCreditConsumptions,
		),
	);
	return {
		sqlite,
		db: createDbClient(createD1Facade(sqlite, { onPrepare })),
		close: () => sqlite.close(),
	};
}

for (const store of ["d1", "pglite"] as const) {
	describe(`credits per run (${store})`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;

		beforeAll(async () => {
			if (store === "d1") {
				const f = d1Fixture();
				db = f.db;
				close = f.close;
			} else {
				const f = await createPGliteFacade();
				db = f.db;
				close = f.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../drizzle-pg", import.meta.url),
					),
				})) {
					for (const ddl of migration.sql) await f.engine.exec(ddl);
				}
				await db.run(
					sql`INSERT INTO organizations(id,name,slug) VALUES ('own','Own','own'),('other','Other','other')`,
				);
				await db.run(
					sql`INSERT INTO billing_plan_versions(id,plan_key,version,name,max_tedis,max_cron_jobs_per_tedi,max_iterations_per_task,effective_at)
					 VALUES ('plan','starter',1,'Starter',10,10,10,${from})`,
				);
				await db.run(
					sql`INSERT INTO billing_usage_periods(id,organization_id,plan_version_id,period_start,period_end)
					 VALUES ('period','own','plan',${from},${to}),('other-period','other','plan',${from},${to})`,
				);
			}
		}, 60000);

		afterAll(async () => {
			await close();
		});

		beforeEach(async () => {
			await db.run(sql`DELETE FROM billing_usage_charges`);
			await db.run(sql`DELETE FROM billing_usage_reservations`);
			await db.run(
				sql`INSERT INTO billing_usage_reservations(id,organization_id,plan_version_id,source,provider,model,period_start,period_end,run_id,idempotency_key,expires_at,created_at,updated_at)
				 VALUES ('hold','own','plan','kernel','fictional','fictional-model',${from},${to},'own-run','hold',${to},${from},${from}),
				 ('second-hold','own','plan','kernel','fictional','fictional-model',${from},${to},'second-run','second',${to},${from},${from}),
				 ('foreign-hold','other','plan','kernel','fictional','fictional-model',${from},${to},'other-run','foreign',${to},${from},${from})`,
			);
		});

		/**
		 * A settled charge. A pre-wallet charge names its run through its D1 hold;
		 * a wallet-settled one (`hold: null`) carries the run and request metadata.
		 */
		async function charge(
			id: string,
			credits: number,
			{
				org = "own",
				hold = "hold" as string | null,
				metadata = {} as Record<string, unknown>,
				occurredAt = from,
				provider = "fictional",
			} = {},
		) {
			const periodId = org === "own" ? "period" : "other-period";
			await db.run(
				sql`INSERT INTO billing_usage_charges(id,organization_id,reservation_id,usage_period_id,provider,model,source,credit_applied_micros,customer_charge_micros,provider_cost_micros,credits,rate_card_version,occurred_at,metadata,created_at)
				 VALUES (${id},${org},${hold},${periodId},${provider},'fictional-model','kernel',999,999,999,${credits},'price-1',${occurredAt},${jsonParameter(db, metadata)},${from})`,
			);
		}

		async function setReservationMetadata(
			id: string,
			metadata: Record<string, unknown>,
		) {
			await db.run(
				sql`UPDATE billing_usage_reservations SET metadata = ${jsonParameter(db, metadata)} WHERE id = ${id}`,
			);
		}

		it("scopes workspace chat charges to its settled turns and billing period", async () => {
			const workspaceChat = { workspaceId: "own-workspace", periodStart: from };
			await setReservationMetadata("hold", {
				source: "workspace_chat",
				workspaceId: "own-workspace",
			});
			await setReservationMetadata("second-hold", {
				source: "workspace_chat",
				workspaceId: "other-workspace",
			});
			await charge("own-charge", 3);
			await charge("outside-period", 4, {
				occurredAt: "2026-09-01T00:00:00.000Z",
			});
			await charge("other-workspace", 100, { hold: "second-hold" });
			// Wallet-settled turns carry the hold's request metadata themselves.
			await charge("wallet-turn", 5, {
				hold: null,
				metadata: {
					runId: "own-run",
					reservation: {
						source: "workspace_chat",
						workspaceId: "own-workspace",
					},
				},
			});
			await charge("wallet-other-workspace", 50, {
				hold: null,
				metadata: {
					runId: "own-run",
					reservation: {
						source: "workspace_chat",
						workspaceId: "other-workspace",
					},
				},
			});
			const input = {
				organizationId: "own",
				runIds: ["own-run", "second-run"],
				workspaceChat,
			};
			expect(await sumRunCredits(db, input)).toEqual({
				credits: 8,
				chargeCount: 2,
			});
			await setReservationMetadata("hold", {
				source: "home_chat",
				workspaceId: "own-workspace",
			});
			expect(await sumRunCredits(db, input)).toEqual({
				credits: 5,
				chargeCount: 1,
			});
		});

		it("sums AI credits per run from pre-wallet and wallet charges and leaves runs without any out", async () => {
			// The reservation's run wins over conflicting charge metadata.
			await charge("first", 3, { metadata: { runId: "second-run" } });
			await charge("second", 4);
			await charge("other-run-call", 7, { hold: "second-hold" });
			await charge("wallet", 6, {
				hold: null,
				metadata: { runId: "second-run" },
			});
			await charge("dynamic-worker", 99, {
				hold: null,
				provider: DYNAMIC_WORKER_PROVIDER,
				metadata: { runId: "own-run" },
			});
			await charge("foreign", 11, { org: "other", hold: "foreign-hold" });
			await charge("foreign-wallet", 13, {
				org: "other",
				hold: null,
				metadata: { runId: "own-run" },
			});
			const byRun = await sumRunCreditsByRun(db, {
				organizationId: "own",
				runIds: ["own-run", "second-run", "other-run", "no-such-run"],
			});
			expect(Object.fromEntries(byRun)).toEqual({
				"own-run": { credits: 7, chargeCount: 2 },
				"second-run": { credits: 13, chargeCount: 2 },
			});
			for (const total of byRun.values()) {
				expect(typeof total.credits).toBe("number");
				expect(typeof total.chargeCount).toBe("number");
			}
			expect(
				(await sumRunCreditsByRun(db, { organizationId: "own", runIds: [] }))
					.size,
			).toBe(0);
		});

		it("sums a conversation's credits across runs, scoped to the organization", async () => {
			await charge("first", 3);
			await charge("second", 4);
			await charge("foreign", 11, { org: "other", hold: "foreign-hold" });
			await charge("orphan", 5, { hold: null });
			expect(
				await sumRunCredits(db, {
					organizationId: "own",
					runIds: ["own-run", "other-run", "own-run"],
				}),
			).toEqual({ credits: 7, chargeCount: 2 });
			expect(
				await sumRunCredits(db, {
					organizationId: "own",
					runIds: ["no-such-run"],
				}),
			).toEqual({ credits: 0, chargeCount: 0 });
			// More run ids than one statement may bind still sums once.
			expect(
				await sumRunCredits(db, {
					organizationId: "own",
					runIds: [
						...Array.from({ length: 150 }, (_, index) => `run-${index}`),
						"own-run",
					],
				}),
			).toEqual({ credits: 7, chargeCount: 2 });
		});
	});
}

describe("credits per run (postgres plan)", () => {
	it("seeks reservation and wallet runs instead of scanning organization charges", async () => {
		const f = await createMigratedPGlite();
		try {
			const seen: [string, unknown][] = [];
			const query = f.engine.query.bind(f.engine);
			f.engine.query = ((text: string, params?: unknown[]) => {
				seen.push([text, params]);
				return query(text, params);
			}) as typeof f.engine.query;
			await f.engine.exec(`
				INSERT INTO organizations(id,name,slug) VALUES ('own','Own','own');
				INSERT INTO billing_plan_versions(id,plan_key,version,name,max_tedis,max_cron_jobs_per_tedi,max_iterations_per_task,effective_at)
				 VALUES ('plan','starter',1,'Starter',10,10,10,'${from}');
				INSERT INTO billing_usage_periods(id,organization_id,plan_version_id,period_start,period_end)
				 VALUES ('period','own','plan','${from}','${to}');
				INSERT INTO billing_usage_charges(id,organization_id,usage_period_id,provider,model,source,credits,occurred_at,metadata)
				 SELECT 'c' || i,'own','period','fictional','fictional-model','kernel',1,'${from}',
				  jsonb_build_object('runId','run-' || i,'reservation',jsonb_build_object('source','workspace_chat','workspaceId','workspace'))
				 FROM generate_series(1,20000) AS i;
				ANALYZE;`);
			await sumRunCreditsByRun(f.db, {
				organizationId: "own",
				runIds: ["run-1", "run-2"],
				workspaceChat: { workspaceId: "workspace", periodStart: from },
			});
			const [text, params] = seen.find(([q]) => q.includes("charge_count"))!;
			const plan = (
				await query<{ "QUERY PLAN": string }>(
					`EXPLAIN ${text}`,
					params as unknown[],
				)
			).rows
				.map((row) => row["QUERY PLAN"])
				.join("\n");
			expect(plan).toContain("idx_billing_charge_org_run");
			expect(plan).not.toContain("Seq Scan on billing_usage_charges");
			expect(plan).not.toContain("idx_billing_charge_org_occurred");
		} finally {
			await f.close();
		}
	});
});

describe("credits per run (d1 plan)", () => {
	it("seeks reservation and wallet runs instead of scanning organization charges", async () => {
		const queries: string[] = [];
		const f = d1Fixture((query) => queries.push(query));
		try {
			await sumRunCreditsByRun(f.db, {
				organizationId: "own",
				runIds: Array.from({ length: 28 }, (_, i) => `run-${i}`),
				workspaceChat: { workspaceId: "workspace", periodStart: from },
			});
			const query = queries.at(-1)!;
			const plan = f.sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...Array.from(query.matchAll(/\?/g), () => "own"))
				.map((row) => String(row.detail))
				.join("\n");
			expect(plan).toContain("MULTI-INDEX OR");
			expect(plan).toContain(
				"idx_billing_charge_reservation (reservation_id=?)",
			);
			expect(plan).toContain(
				"idx_billing_reservation_org_run (organization_id=? AND run_id=?)",
			);
			expect(plan).toContain(
				"idx_billing_charge_org_run (organization_id=? AND <expr>=?)",
			);
			expect(plan).not.toContain("idx_billing_charge_org_occurred");
		} finally {
			f.close();
		}
	});
});

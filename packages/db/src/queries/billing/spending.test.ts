import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { DYNAMIC_WORKER_PROVIDER } from "@tedix/api-contract/utils/credit-pricing";
import { eq, sql } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import type { DbClient } from "../../client";
import {
	billingUsageCharges,
	billingUsageReservations,
} from "../../schema-pg/tables/billing";
import { createMigratedPostgres } from "../../test/test-postgres";
import { sumRunCredits, sumRunCreditsByRun } from "./spending";

const from = "2026-10-01T00:00:00.000Z";
const to = "2026-11-01T00:00:00.000Z";
const pgSeed = `
	INSERT INTO organizations(id,name,slug) VALUES ('own','Own','own'),('other','Other','other');
	INSERT INTO billing_plan_versions(id,plan_key,version,name,max_tedis,max_cron_jobs_per_tedi,max_iterations_per_task,effective_at)
	 VALUES ('plan','starter',1,'Starter',10,10,10,'${from}');
	INSERT INTO billing_usage_periods(id,organization_id,plan_version_id,period_start,period_end)
	 VALUES ('period','own','plan','${from}','${to}'),('other-period','other','plan','${from}','${to}');`;

describe("credits per run", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;

	beforeAll(async () => {
		const f = await createMigratedPostgres();
		db = f.db;
		close = f.close;
		await f.engine.exec(pgSeed);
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
	 * A settled charge. A pre-wallet charge names its run through its hold;
	 * a wallet-settled one (`hold: null`) carries the run and request metadata.
	 */
	async function charge(
		id: string,
		credits: number,
		{
			org = "own",
			hold = "hold" as string | null,
			metadata = {} as Record<string, JsonValue>,
			occurredAt = from,
			provider = "fictional",
		} = {},
	) {
		const periodId = org === "own" ? "period" : "other-period";
		await db.insert(billingUsageCharges).values({
			id,
			organizationId: org,
			reservationId: hold,
			usagePeriodId: periodId,
			provider,
			model: "fictional-model",
			source: "kernel",
			creditAppliedMicros: 999,
			customerChargeMicros: 999,
			providerCostMicros: 999,
			credits,
			rateCardVersion: "price-1",
			occurredAt,
			metadata,
			createdAt: from,
		});
	}

	async function setReservationMetadata(
		id: string,
		metadata: Record<string, JsonValue>,
	) {
		await db
			.update(billingUsageReservations)
			.set({ metadata })
			.where(eq(billingUsageReservations.id, id));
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

	it("sums AI credits per run from pre-wallet and wallet charges, scoped to the organization", async () => {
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
		await charge("orphan", 5, { hold: null });
		const byRun = await sumRunCreditsByRun(db, {
			organizationId: "own",
			runIds: ["own-run", "second-run", "other-run", "no-such-run"],
		});
		expect(Object.fromEntries(byRun)).toEqual({
			"own-run": { credits: 7, chargeCount: 2 },
			"second-run": { credits: 13, chargeCount: 2 },
		});
		expect(
			(await sumRunCreditsByRun(db, { organizationId: "own", runIds: [] }))
				.size,
		).toBe(0);
		// Duplicate run ids, and more than one statement may bind, sum once.
		expect(
			await sumRunCredits(db, {
				organizationId: "own",
				runIds: [
					...Array.from({ length: 150 }, (_, index) => `run-${index}`),
					"own-run",
					"own-run",
				],
			}),
		).toEqual({ credits: 7, chargeCount: 2 });
	});
});

describe("credits per run (postgres plan)", () => {
	it("seeks reservation and wallet runs instead of scanning organization charges", async () => {
		const seen: [string, unknown[]][] = [];
		const f = await createMigratedPostgres((text, params) =>
			seen.push([text, params]),
		);
		try {
			await f.engine.exec(`${pgSeed}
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
				await f.engine.query<{ "QUERY PLAN": string }>(
					`EXPLAIN ${text}`,
					params,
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

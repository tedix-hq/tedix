import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { BILLING_CATALOG_PLAN_KEYS } from "@tedix/api-contract/schemas/billing";
import { createCoreStore } from "@tedix/db/core-store/client";
import { getCreditPoolSnapshot } from "@tedix/db/queries/billing/credit-pool";
import { createOrganization } from "@tedix/db/queries/organizations/records";
import { billingPlanVersions } from "@tedix/db/schema/billing";
import setupTestPostgres from "@tedix/db/test/postgres-global-setup";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	createIsolatedDatabase,
	migratedTemplate,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { publishBillingPlans } from "./billing-plans.ts";
import type { Env } from "./env.ts";

let stopServer: (() => Promise<void>) | undefined;
let serverUrl: string;
let template: string;

beforeAll(async () => {
	stopServer = await setupTestPostgres();
	serverUrl = testPostgresUrl();
	template = await migratedTemplate(serverUrl);
}, 240_000);
afterAll(() => stopServer?.());

type Publish = (body: object, gitSha?: string) => Promise<Response>;

async function withStore(
	run: (sql: postgres.Sql, publish: Publish, url: string) => Promise<void>,
) {
	const database = await createIsolatedDatabase(serverUrl, template);
	const sql = postgres(database.url);
	try {
		await run(
			sql,
			(body, gitSha = "a".repeat(40)) =>
				publishBillingPlans(
					new Request("https://core-copy.test/billing-plans", {
						method: "POST",
						body: JSON.stringify(body),
					}),
					{
						GIT_SHA: gitSha,
						HYPERDRIVE: { connectionString: database.url },
					} as Env,
				),
			database.url,
		);
	} finally {
		await sql.end();
		await database.drop();
	}
}

function approvedDefinitions() {
	// The reviewed D1 migration is the independent reference for the rows
	// published into the migrated Postgres database above.
	const sqlite = new DatabaseSync(":memory:");
	try {
		// The DDL fixture helper omits SQL-expression defaults.
		sqlite.exec(
			schemaDdl(billingPlanVersions).replace(
				'"created_at" text NOT NULL',
				'"created_at" text NOT NULL DEFAULT CURRENT_TIMESTAMP',
			),
		);
		sqlite.exec(
			readFileSync(
				new URL(
					"../../../packages/db/drizzle/20261201090406_organization-fee-plans-v5/migration.sql",
					import.meta.url,
				),
				"utf8",
			),
		);
		return sqlite
			.prepare("SELECT * FROM billing_plan_versions ORDER BY id")
			.all()
			.map(
				({
					version: _version,
					created_at: _createdAt,
					credit_fx,
					metadata,
					allow_overage,
					...row
				}) => ({
					...row,
					credit_fx: JSON.parse(String(credit_fx)),
					metadata: JSON.parse(String(metadata)),
					allow_overage: allow_overage === 1,
				}),
			);
	} finally {
		sqlite.close();
	}
}

test("plans and inserts the approved definitions, then replans unchanged without moving the v4 subscriber", async () => {
	await withStore(async (sql, publish) => {
		await sql`INSERT INTO billing_plan_versions
			(id, plan_key, version, status, name, max_tedis, max_cron_jobs_per_tedi,
			 max_iterations_per_task, metadata, effective_at)
			VALUES ('enterprise-eur-v4', 'enterprise', 8, 'active', 'Enterprise', 100, 25, 32,
			        '{"stripeCatalogVersion":4}', '2026-10-13T00:00:00.000Z')`;
		await sql`INSERT INTO organizations (id, name, slug) VALUES ('subscriber', 'Subscriber', 'subscriber')`;
		await sql`INSERT INTO billing_accounts
			(organization_id, plan_version_id, billing_mode, stripe_subscription_id, period_start, period_end)
			VALUES ('subscriber', 'enterprise-eur-v4', 'stripe', 'sub_fixture',
			        '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`;
		const oldAccount = await sql`SELECT * FROM billing_accounts`;
		const oldPlan = await sql`SELECT * FROM billing_plan_versions`;
		const preview = await publish({ mode: "plan" });
		expect(preview.status).toBe(200);
		const plan = await preview.json();
		expect(plan.catalogHash).toMatch(/^[a-f0-9]{64}$/);
		expect(plan.planHash).toMatch(/^[a-f0-9]{64}$/);
		expect(plan).toMatchObject({
			productSha: "a".repeat(40),
			catalogVersion: 5,
			plans: [
				...BILLING_CATALOG_PLAN_KEYS.map((key) => ({
					key,
					id: `${key}-eur-v5`,
					action: "create",
					nextVersion: key === "enterprise" ? 9 : 1,
				})),
				{
					key: "starter",
					id: "starter-trial-500",
					action: "create",
					nextVersion: 1,
				},
			],
		});
		expect(await (await publish({ mode: "plan" })).json()).toEqual(plan);
		expect(await sql`SELECT * FROM billing_plan_versions`).toEqual(oldPlan);

		expect((await publish({ mode: "apply" })).status).toBe(400);
		expect(
			(
				await publish(
					{ mode: "apply", expectedPlanHash: plan.planHash },
					"b".repeat(40),
				)
			).status,
		).toBe(409);
		expect(await sql`SELECT * FROM billing_plan_versions`).toEqual(oldPlan);

		const approval = { mode: "apply", expectedPlanHash: plan.planHash };
		const applied = await publish(approval);
		expect(applied.status).toBe(200);
		expect(await applied.json()).toEqual({
			applied: true,
			planHash: plan.planHash,
		});
		const rows =
			await sql`SELECT to_jsonb(p) - 'version' - 'created_at' AS definition
			FROM billing_plan_versions p WHERE p.id LIKE '%-eur-v5' ORDER BY p.id`;
		expect(rows.map(({ definition }) => definition)).toEqual(
			approvedDefinitions(),
		);
		expect(
			await sql`SELECT * FROM billing_plan_versions WHERE id = 'enterprise-eur-v4'`,
		).toEqual(oldPlan);
		expect(await sql`SELECT * FROM billing_accounts`).toEqual(oldAccount);

		expect((await publish(approval)).status).toBe(409);
		const rerun = await (await publish({ mode: "plan" })).json();
		expect(rerun.plans).toEqual(
			plan.plans.map((action: object) => ({
				...action,
				action: "unchanged",
				nextVersion: null,
			})),
		);
		expect(
			(await publish({ mode: "apply", expectedPlanHash: rerun.planHash }))
				.status,
		).toBe(200);
		expect(
			await sql`SELECT count(*)::int AS count FROM billing_plan_versions`,
		).toEqual([{ count: 7 }]);
	});
});

test("upgrades only Starter and gives the new allowance only to new trials", async () => {
	await withStore(async (sql, publish, url) => {
		for (const paidPlan of approvedDefinitions()) {
			await sql`INSERT INTO billing_plan_versions ${sql({ ...paidPlan, version: 1 })}`;
		}
		await sql`INSERT INTO billing_plan_versions
			(id, plan_key, version, status, name, included_monthly_credits, max_tedis,
			 max_cron_jobs_per_tedi, max_iterations_per_task, effective_at)
			VALUES ('starter-example', 'starter', 2, 'active', 'Starter', 100, 1, 2, 8,
			        '2026-11-25T00:00:00.000Z')`;
		const store = await createCoreStore({ CORE_DATABASE_URL: url });
		try {
			const trial = (name: string) =>
				createOrganization(
					store.db,
					{ name, slug: name, descopeTenantId: name },
					{ settlementMode: "managed" },
				);
			const existing = await trial("existing");
			const before =
				await sql`SELECT * FROM billing_accounts WHERE organization_id = ${existing.id}`;
			const plan = await (await publish({ mode: "plan" })).json();
			expect(plan.plans).toEqual([
				...BILLING_CATALOG_PLAN_KEYS.map((key) => ({
					key,
					id: `${key}-eur-v5`,
					action: "unchanged",
					nextVersion: null,
				})),
				{
					key: "starter",
					id: "starter-trial-500",
					action: "create",
					nextVersion: 3,
				},
			]);
			expect(
				(await publish({ mode: "apply", expectedPlanHash: plan.planHash }))
					.status,
			).toBe(200);
			const fresh = await trial("fresh");
			expect(
				await sql`SELECT * FROM billing_accounts WHERE organization_id = ${existing.id}`,
			).toEqual(before);
			const credits = (organizationId: string) =>
				getCreditPoolSnapshot(store.db, {
					organizationId,
					now: new Date().toISOString(),
				});
			expect(await credits(existing.id)).toMatchObject({
				includedCredits: 100,
			});
			expect(await credits(fresh.id)).toMatchObject({
				includedCredits: 500,
				availableCredits: 500,
			});
			const [starter] =
				await sql`SELECT metadata FROM billing_plan_versions WHERE id = 'starter-trial-500'`;
			expect(starter?.metadata).toEqual({});
		} finally {
			await store.close();
		}
	});
});

test("rolls back all rows when Postgres refuses one approved insert", async () => {
	await withStore(async (sql, publish) => {
		const { planHash } = await (await publish({ mode: "plan" })).json();
		await sql`ALTER TABLE billing_plan_versions ADD CONSTRAINT fixture_rejection CHECK (plan_key <> 'group')`;
		const failure = await publish({
			mode: "apply",
			expectedPlanHash: planHash,
		});
		expect(failure.status).toBe(500);
		expect(await failure.json()).toEqual({
			error: "Billing plan publication failed",
		});
		expect(await sql`SELECT id FROM billing_plan_versions`).toEqual([]);
	});
});

test("refuses an older approval after a concurrent catalog writer commits", async () => {
	await withStore(async (sql, publish) => {
		const { planHash } = await (await publish({ mode: "plan" })).json();
		let apply: Promise<Response> | undefined;
		await sql.begin(async (writer) => {
			await writer`INSERT INTO billing_plan_versions
				(id, plan_key, version, name, max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task, effective_at)
				VALUES ('startup-other', 'startup', 7, 'Startup', 1, 1, 1, '2026-12-01T00:00:00.000Z')`;
			apply = publish({ mode: "apply", expectedPlanHash: planHash });
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline) {
				const [lock] = await sql`SELECT 1 FROM pg_locks
					WHERE relation = 'billing_plan_versions'::regclass
					  AND mode = 'ShareRowExclusiveLock' AND NOT granted`;
				if (lock) return;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			throw new Error(
				"Publisher never waited on the concurrent catalog writer",
			);
		});
		expect((await apply)?.status).toBe(409);
		expect(await sql`SELECT id FROM billing_plan_versions`).toEqual([
			{ id: "startup-other" },
		]);
	});
});

test("refuses a v5 ID with conflicting contents rather than treating it as unchanged", async () => {
	await withStore(async (sql, publish) => {
		await sql`INSERT INTO billing_plan_versions
			(id, plan_key, version, name, max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task, effective_at)
			VALUES ('startup-eur-v5', 'startup', 1, 'Incorrect', 1, 1, 1, '2026-12-01T00:00:00.000Z')`;
		expect((await publish({ mode: "plan" })).status).toBe(409);
		expect(await sql`SELECT id, name FROM billing_plan_versions`).toEqual([
			{ id: "startup-eur-v5", name: "Incorrect" },
		]);
	});
});

import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable } from "../core-store/client";
import { DatabaseSync } from "node:sqlite";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createDbClient } from "../client";
import { billingAccounts, billingPlanVersions } from "../schema/billing";
import { organizations } from "../schema/organizations";
import { principalIdentities } from "../schema/principal-identities";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { createOrganization } from "./organizations/records";
import { ensureOrgAndMember } from "./organization-sync";

const NOW = "2026-07-29T00:00:00.000Z";

function d1Fixture() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	return createDbClient(createD1Facade(sqlite));
}

async function setup() {
	const result = await createMigratedPostgres();
	onTestFinished(result.close);
	return result;
}

async function seedStarterPlan(db: Awaited<ReturnType<typeof setup>>["db"]) {
	await db.insert(coreTable(db, billingPlanVersions)).values({
		id: "plan-starter-1",
		planKey: "starter",
		version: 1,
		status: "active",
		name: "Starter",
		currency: "usd",
		monthlyPriceMicros: 0,
		annualPriceMicros: 0,
		maxTedis: 1,
		maxCronJobsPerTedi: 1,
		maxIterationsPerTask: 1,
		allowOverage: false,
		effectiveAt: NOW,
		createdAt: NOW,
	});
}

describe("createOrganization", () => {
	let context: Awaited<ReturnType<typeof setup>>;

	beforeEach(async () => {
		context = await setup();
		await seedStarterPlan(context.db);
	});

	it("provisions the same organization and billing defaults on both engines", async () => {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec(schemaDdl(billingPlanVersions, organizations, billingAccounts));
		const d1 = createDbClient(createD1Facade(sqlite));
		await seedStarterPlan(d1);
		const provision = async (db: typeof context.db) => {
			const org = await createOrganization(
				db,
				{ name: "Acme", slug: "Acme", descopeTenantId: "T-acme" },
				{ settlementMode: "managed" },
			);
			const accounts = await db.select().from(coreTable(db, billingAccounts));
			expect(accounts).toHaveLength(1);
			expect(accounts[0]?.organizationId).toBe(org.id);
			return {
				slug: org.slug,
				plan: accounts[0]?.planVersionId,
				status: accounts[0]?.status,
				mode: accounts[0]?.billingMode,
			};
		};
		const postgres = await provision(context.db);
		expect(postgres).toEqual({
			slug: "acme",
			plan: "plan-starter-1",
			status: "trial",
			mode: "trial",
		});
		expect(await provision(d1)).toEqual(postgres);
	});

	it("leaves no organization behind when the plan is missing", async () => {
		await context.engine.exec("DELETE FROM billing_plan_versions");

		await expect(
			createOrganization(
				context.db,
				{
					name: "Orphan",
					slug: "orphan",
					descopeTenantId: "T-orphan",
				},
				{ settlementMode: "managed" },
			),
		).rejects.toThrow(/Active billing plan not found/);

		const rows = await context.db
			.select()
			.from(coreTable(context.db, organizations));
		expect(rows).toHaveLength(0);
	});

	it("proves db.transaction() is unusable on D1", async () => {
		// The guard the other cases rely on. If this ever stops throwing, the
		// facade has drifted permissive and the regression it protects against
		// can reach production again.
		await expect(
			d1Fixture().transaction(async () => {
				throw new Error("D1 did not reject BEGIN");
			}),
		).rejects.toThrow(/Failed query: begin/);
	});

	it("rolls the organization back when the billing write fails", async () => {
		await context.engine.exec(`
   CREATE FUNCTION reject_billing_account() RETURNS trigger LANGUAGE plpgsql AS $body$
   BEGIN RAISE EXCEPTION 'billing unavailable'; END; $body$;
   CREATE TRIGGER reject_billing_account BEFORE INSERT ON billing_accounts
   FOR EACH ROW EXECUTE FUNCTION reject_billing_account();
  `);
		await expect(
			createOrganization(
				context.db,
				{ name: "Acme", slug: "acme", descopeTenantId: "T-acme" },
				{ settlementMode: "managed" },
			),
		).rejects.toThrow("billing unavailable");
		expect(
			await context.db.select().from(coreTable(context.db, organizations)),
		).toEqual([]);
		expect(
			await context.db.select().from(coreTable(context.db, billingAccounts)),
		).toEqual([]);
	});

	it("provisions disabled installations with an active internal backing row", async () => {
		const org = await createOrganization(
			context.db,
			{
				name: "Self hosted",
				slug: "self-hosted",
				descopeTenantId: "T-self-hosted",
			},
			{
				settlementMode: "disabled",
				runtimeEntitlementGrants: [
					{ key: "browser-runtime", status: "active", source: "operator" },
				],
			},
		);
		const [account] = await context.db
			.select()
			.from(coreTable(context.db, billingAccounts));
		expect(account).toMatchObject({
			organizationId: org.id,
			status: "active",
			billingMode: "internal",
			stripeEnvironment: null,
		});
		expect(account?.metadata).toMatchObject({
			runtimeEntitlementSource: "installation",
			runtimeEntitlementGrants: [
				{ key: "browser-runtime", status: "active", source: "operator" },
			],
		});
	});

	it("binds exact Descope identities to canonical org and user principals", async () => {
		const result = await ensureOrgAndMember(context.db, {
			settlementMode: "managed",
			descopeTenantId: "T-acme",
			descopeUserId: "U-owner",
			identityIssuer: "https://auth.example.test/P-project",
			email: "owner@example.test",
			name: "Owner",
			organizationName: "Acme",
		});

		expect(result.organization.id).not.toBe("T-acme");
		expect(result.user.id).not.toBe("U-owner");
		expect(result.member.userId).toBe(result.user.id);
		const mappings = await context.db.select().from(principalIdentities);
		expect(mappings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					principalType: "organization",
					principalId: result.organization.id,
					subject: "T-acme",
				}),
				expect.objectContaining({
					principalType: "user",
					principalId: result.user.id,
					subject: "U-owner",
				}),
			]),
		);
	});
});

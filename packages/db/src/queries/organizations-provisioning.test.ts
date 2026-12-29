import { createMigratedPostgres } from "../test/test-postgres";
import { organizationMembers, organizations } from "../schema-pg/tables/access";
import {
	billingAccounts,
	billingPlanVersions,
} from "../schema-pg/tables/billing";
import { principalIdentities, users } from "../schema-pg/tables/organizations";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { createOrganization } from "./organizations/records";
import { ensureOrgAndMember } from "./organization-sync";

const NOW = "2026-07-29T00:00:00.000Z";

async function setup() {
	const result = await createMigratedPostgres();
	onTestFinished(result.close);
	return result;
}

async function seedStarterPlan(db: Awaited<ReturnType<typeof setup>>["db"]) {
	await db.insert(billingPlanVersions).values({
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

	it("provisions the organization and managed billing defaults", async () => {
		const { db } = context;
		const org = await createOrganization(
			db,
			{ name: "Acme", slug: "Acme", descopeTenantId: "T-acme" },
			{ settlementMode: "managed" },
		);
		const accounts = await db.select().from(billingAccounts);
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.organizationId).toBe(org.id);
		expect({
			slug: org.slug,
			plan: accounts[0]?.planVersionId,
			status: accounts[0]?.status,
			mode: accounts[0]?.billingMode,
		}).toEqual({
			slug: "acme",
			plan: "plan-starter-1",
			status: "trial",
			mode: "trial",
		});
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
		).rejects.toThrow();

		const rows = await context.db.select().from(organizations);
		expect(rows).toHaveLength(0);
	});

	it("commits the founder with billing and the org, or rolls all three back", async () => {
		const { db } = context;
		const userId = crypto.randomUUID();
		const creator = {
			userId,
			email: "owner@example.com",
			name: null,
		};
		const org = { name: "Acme", slug: "acme", descopeTenantId: "T-acme" };
		const options = { settlementMode: "managed", creator } as const;
		await context.engine.exec(`
			CREATE FUNCTION reject_founder() RETURNS trigger LANGUAGE plpgsql AS $body$
			BEGIN RAISE EXCEPTION 'membership unavailable'; END; $body$;
			CREATE TRIGGER reject_founder BEFORE INSERT ON organization_members
			FOR EACH ROW EXECUTE FUNCTION reject_founder();
		`);
		await expect(createOrganization(db, org, options)).rejects.toThrow(
			"membership unavailable",
		);
		expect(await db.select().from(organizations)).toEqual([]);
		expect(await db.select().from(billingAccounts)).toEqual([]);

		await context.engine.exec(
			"DROP TRIGGER reject_founder ON organization_members",
		);
		await db.insert(users).values({
			id: userId,
			email: creator.email,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const created = await createOrganization(db, org, options);
		expect(await db.select().from(organizationMembers)).toMatchObject([
			{
				...creator,
				// Nobody gave a name, so the membership has the one made of the address.
				name: "Owner",
				organizationId: created.id,
				role: "owner",
				status: "active",
				kind: "human",
			},
		]);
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
		expect(await context.db.select().from(organizations)).toEqual([]);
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
		const [account] = await context.db.select().from(billingAccounts);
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

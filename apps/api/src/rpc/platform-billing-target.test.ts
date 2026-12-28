import { createRouterClient } from "@orpc/server";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import {
	billingAccounts,
	billingPlanVersions,
} from "@tedix/db/schema-pg/tables/billing";
import { principalIdentities } from "@tedix/db/schema-pg/tables/organizations";
import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import type { BaseContext } from "./orpc";
import { billingContractRouter } from "./routers/billing";

/** Platform billing tools reach an organization the operator is not in; nothing else does. */

const home = "00000000-0000-4000-8000-000000000001";
const customer = "00000000-0000-4000-8000-000000000002";
const issuer = "https://auth.tedix.dev/P2fictional";
const day = 86_400_000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

type Core = Awaited<ReturnType<typeof migratedCoreFixture>>;
let core: Core;

beforeEach(async () => {
	core = await migratedCoreFixture();
	const { db } = core;
	await seedCoreOrganizations(db, home, customer);
	const people = [
		{ id: "operator", organizationId: home, role: "owner" as const },
		{ id: "home-owner", organizationId: home, role: "owner" as const },
		{
			id: "former-operator",
			organizationId: home,
			role: "owner" as const,
			status: "deactivated" as const,
		},
		{
			id: "agent-seat",
			organizationId: home,
			role: "member" as const,
			kind: "browser_agent" as const,
			representedUserId: "operator",
		},
		{
			id: "customer-member",
			organizationId: customer,
			role: "member" as const,
		},
		{ id: "customer-owner", organizationId: customer, role: "owner" as const },
	];
	await db.insert(organizationMembers).values(
		people.map((person) => ({
			status: "active" as const,
			...person,
			userId: person.id,
			email: `${person.id}@example.test`,
		})),
	);
	await db.insert(principalIdentities).values(
		people.map(({ id }) => ({
			id: `identity-${id}`,
			principalType: "user" as const,
			principalId: id,
			provider: "descope",
			issuer,
			subject: id,
		})),
	);
	await db.insert(billingPlanVersions).values(
		(["solo", "enterprise"] as const).map((planKey) => ({
			id: `${planKey}-1`,
			planKey,
			version: 1,
			status: "active" as const,
			name: planKey,
			includedMonthlyCredits: 1000,
			maxTedis: 5,
			maxCronJobsPerTedi: 5,
			maxIterationsPerTask: 64,
			allowOverage: false,
			effectiveAt: at(-300 * day),
			createdAt: at(-300 * day),
		})),
	);
	await db.insert(billingAccounts).values({
		organizationId: customer,
		planVersionId: "solo-1",
		status: "trial",
		billingMode: "trial",
		periodStart: at(-day),
		periodEnd: at(29 * day),
		entitlementVersion: 1,
		createdAt: at(-day),
		updatedAt: at(-day),
	});
});

/** A person's call as the MCP gateway forwards it, addressed to the customer. */
function forwarded(
	sub: string,
	scopes = "platform:admin",
	extra: Record<string, string> = {},
) {
	const token = `e30.${btoa(JSON.stringify({ sub, iss: issuer, exp: 4_000_000_000, scope: scopes }))}.signature`;
	const context = {
		db: core.db,
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "P2fictional",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
		},
		url: new URL("https://api/rpc/billing"),
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-user",
			"X-Forwarded-Authorization": `Bearer ${token}`,
			"X-Tedix-Mcp-Caller-Scopes": scopes,
			"X-Tedix-Org-Id": customer,
			...extra,
		}),
		serviceBindingPrincipal: "mcp-edge",
	} as unknown as BaseContext;
	return createRouterClient({ billing: billingContractRouter }, { context })
		.billing;
}

const plan = () => ({
	organizationId: customer,
	planKey: "enterprise" as const,
	idempotencyKey: "customer-trial-1",
	reason: "Show the customer the plan",
	endsAt: at(7 * day),
});
const end = {
	organizationId: customer,
	assignmentKey: "customer-trial-1",
	reason: "Trial finished",
};

async function auditRows() {
	const { rows } = await core.engine.query<Record<string, unknown>>(
		"SELECT action, actor_id, organization_id FROM audit_events ORDER BY action",
	);
	return rows;
}

const account = async () =>
	(await getBillingEntitlement(core.db, customer))?.account;

describe("a platform billing operator outside the organization", () => {
	it("assigns and ends a plan, with a receipt for each in that organization", async () => {
		await expect(
			forwarded("operator").assignInternalPlan(plan()),
		).resolves.toMatchObject({
			organizationId: customer,
			planVersionId: "enterprise-1",
			alreadyAssigned: false,
		});
		await expect(
			forwarded("operator").endInternalPlan(end),
		).resolves.toMatchObject({ planKey: "solo", billingMode: "trial" });
		const receipt = { actor_id: "operator", organization_id: customer };
		expect(await auditRows()).toEqual([
			{ action: "billing.internal_plan_assigned", ...receipt },
			{ action: "billing.internal_plan_ended", ...receipt },
		]);
	});

	it("grants a usage reset", async () => {
		await expect(
			forwarded("operator").grantUsageReset({
				organizationId: customer,
				expiresAt: at(day),
			}),
		).resolves.toMatchObject({ available: [{ status: "available" }] });
	});

	it("still cannot touch a Stripe-linked organization", async () => {
		await core.engine.exec(
			"UPDATE billing_accounts SET stripe_customer_id = 'cus_fictional'",
		);
		await expect(
			forwarded("operator").assignInternalPlan(plan()),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await auditRows()).toEqual([]);
	});

	it("still needs a membership for every other billing call", async () => {
		const operator = forwarded("operator");
		for (const call of [
			() => operator.getOverview(),
			() => operator.listUsageResets({ organizationId: customer }),
			() => operator.useUsageReset({}),
		])
			await expect(call()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("You are not a member"),
			});
	});
});

describe("everyone else is refused", () => {
	it.each([
		["a member of the organization", "customer-member", "mcp:billing.write"],
		["its owner", "customer-owner", "mcp:billing.write"],
		["an owner elsewhere", "home-owner", "mcp:billing.write"],
		["an agent seat with platform admin", "agent-seat", "platform:admin"],
		["a removed platform admin", "former-operator", "platform:admin"],
	])("%s", async (_label, sub, scopes) => {
		const caller = forwarded(sub, scopes);
		for (const call of [
			() => caller.assignInternalPlan(plan()),
			() => caller.endInternalPlan(end),
		])
			await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await account()).toMatchObject({
			billingMode: "trial",
			planVersionId: "solo-1",
		});
		expect(await auditRows()).toEqual([]);
	});

	it("an agent session of the operator", async () => {
		await expect(
			forwarded("operator", "platform:admin", {
				[OWNER_HOST_SESSION_HEADER]: "00000000-0000-4000-8000-000000000009",
			}).assignInternalPlan(plan()),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
});

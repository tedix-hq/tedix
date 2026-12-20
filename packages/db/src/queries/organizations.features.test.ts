import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
/**
 * Organization features — plan defaults, explicit overrides and the widget
 * quota projection, executed against migrated Postgres with real billing rows.
 */

import { onTestFinished, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { billingAccounts, billingPlanVersions } from "../schema/billing";
import {
	DEFAULT_ORGANIZATION_FEATURES_BY_PLAN,
	organizations,
} from "../schema/organizations";
import { getOrganizationById } from "./organizations/records";
import {
	buildApplyOrganizationPlanFeaturesStatement,
	getOrganizationFeatures,
} from "./organizations/features";
import { listOrganizationWidgetQuotaStatus } from "./organizations/widget-quota";

const NOW = "2026-10-20T12:00:00.000Z";
const PAST = "2026-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

const WIDGET = {
	version: 1 as const,
	title: "Assistant",
	subtitle: "How can I help?",
	product: "Tedix",
	conversationStarters: [],
};

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return db;
}

const METADATA = {
	contactEmail: "ops@example.test",
	timezone: "Europe/Berlin",
	tediWidget: {
		...WIDGET,
		turnQuota: { visitorTurnsPerHour: 20, originTurnsPerHour: 500 },
	},
};

async function seedOrganization(
	db: DbClient,
	id: string,
	provisioning: { os: boolean } = { os: true },
) {
	await db.insert(coreTable(db, organizations)).values({
		id,
		name: "Fictional Co",
		slug: id,
		descopeTenantId: `T_${id}`,
		features: { ...provisioning, maxApps: 999, customDomain: true },
		metadata: METADATA,
		createdAt: NOW,
		updatedAt: NOW,
	});
}

async function seedStarterAccount(db: DbClient, organizationId: string) {
	await db.insert(coreTable(db, billingPlanVersions)).values({
		id: "plan-starter-1",
		planKey: "starter",
		version: 1,
		status: "active",
		name: "Starter",
		maxTedis: 1,
		maxCronJobsPerTedi: 1,
		maxIterationsPerTask: 1,
		effectiveAt: PAST,
		createdAt: PAST,
	});
	await db.insert(coreTable(db, billingAccounts)).values({
		organizationId,
		planVersionId: "plan-starter-1",
		status: "active",
		billingMode: "stripe",
		periodStart: PAST,
		periodEnd: FUTURE,
		createdAt: NOW,
		updatedAt: NOW,
	});
}

describe("buildApplyOrganizationPlanFeaturesStatement", () => {
	it("replaces features with the plan defaults and leaves every other column alone", async () => {
		const db = await setup();
		await seedOrganization(db, "org-plan");

		await buildApplyOrganizationPlanFeaturesStatement(
			db,
			"org-plan",
			"growth",
			FUTURE,
		);
		const updated = (await getOrganizationById(db, "org-plan"))!;

		expect(updated.features).toEqual({
			...DEFAULT_ORGANIZATION_FEATURES_BY_PLAN.growth,
			os: true,
		});
		expect(updated.metadata).toEqual(METADATA);
		expect(updated).toMatchObject({
			name: "Fictional Co",
			slug: "org-plan",
			descopeTenantId: "T_org-plan",
			createdAt: NOW,
		});
		expect(updated.updatedAt).toBe(FUTURE);
	});

	it("preserves disabled OS provisioning through plan changes", async () => {
		const db = await setup();
		await seedOrganization(db, "org-disabled", { os: false });
		for (const tier of ["business", "starter"] as const) {
			await buildApplyOrganizationPlanFeaturesStatement(
				db,
				"org-disabled",
				tier,
				NOW,
			);
			const disabled = (await getOrganizationById(db, "org-disabled"))!;
			expect(disabled.features).toEqual({
				...DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[tier],
				os: false,
			});
		}
	});
});

describe("getOrganizationFeatures", () => {
	it("merges stored overrides over the plan defaults", async () => {
		const db = await setup();
		await seedOrganization(db, "org-features");
		await seedStarterAccount(db, "org-features");

		expect(await getOrganizationFeatures(db, "org-features")).toEqual({
			...DEFAULT_ORGANIZATION_FEATURES_BY_PLAN.starter,
			os: true,
			maxApps: 999,
			customDomain: true,
		});
	});

	it("returns null without a billing entitlement or organization", async () => {
		const db = await setup();
		await seedOrganization(db, "org-unbilled");

		expect(await getOrganizationFeatures(db, "org-unbilled")).toBeNull();
		expect(await getOrganizationFeatures(db, "org-missing")).toBeNull();
	});
});

describe("listOrganizationWidgetQuotaStatus", () => {
	it("orders by slug and projects only the quota regardless of other metadata", async () => {
		const db = await setup();
		await db.insert(coreTable(db, organizations)).values([
			{
				id: "org-z",
				name: "Zed",
				slug: "zed",
				metadata: METADATA,
				createdAt: NOW,
				updatedAt: NOW,
			},
			{
				id: "org-a",
				name: "Alpha",
				slug: "alpha",
				metadata: { ...METADATA, tediWidget: WIDGET },
				createdAt: NOW,
				updatedAt: NOW,
			},
		]);

		expect(await listOrganizationWidgetQuotaStatus(db)).toEqual([
			{
				id: "org-a",
				slug: "alpha",
				name: "Alpha",
				visitorTurnsPerHour: null,
				originTurnsPerHour: null,
			},
			{
				id: "org-z",
				slug: "zed",
				name: "Zed",
				visitorTurnsPerHour: 20,
				originTurnsPerHour: 500,
			},
		]);
	});
});

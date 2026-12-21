import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { onTestFinished, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import {
	billingAccounts,
	billingPlanVersions,
	type BillingAccountStatus,
	type BillingPlanKey,
} from "../schema/billing";
import {
	organizations,
	type OrganizationFeatures,
} from "../schema/organizations";
import { canCreateApp } from "./organizations/features";

const NOW = "2026-10-20T12:00:00.000Z";
const PAST = "2026-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

async function setup() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return db;
}

async function seedPlan(db: DbClient, planKey: BillingPlanKey) {
	const id = `plan-${planKey}-1`;
	await db.insert(coreTable(db, billingPlanVersions)).values({
		id,
		planKey,
		version: 1,
		status: "active",
		name: planKey,
		maxTedis: 1,
		maxCronJobsPerTedi: 1,
		maxIterationsPerTask: 1,
		effectiveAt: PAST,
		createdAt: PAST,
	});
	return id;
}

async function seedOrganization(
	db: DbClient,
	input: {
		id: string;
		appsCount?: number;
		features?: OrganizationFeatures | null;
	},
) {
	await db.insert(coreTable(db, organizations)).values({
		id: input.id,
		name: input.id,
		slug: input.id,
		appsCount: input.appsCount ?? 0,
		features: input.features ?? null,
		createdAt: NOW,
		updatedAt: NOW,
	});
}

async function seedBillingAccount(
	db: DbClient,
	input: {
		organizationId: string;
		planVersionId: string;
		status: BillingAccountStatus;
		periodEnd?: string;
	},
) {
	await db.insert(coreTable(db, billingAccounts)).values({
		organizationId: input.organizationId,
		planVersionId: input.planVersionId,
		status: input.status,
		billingMode: input.status === "trial" ? "trial" : "stripe",
		periodStart: PAST,
		periodEnd: input.periodEnd ?? FUTURE,
		createdAt: NOW,
		updatedAt: NOW,
	});
}

describe("canCreateApp", () => {
	it("rejects an unknown organization", async () => {
		const db = await setup();
		expect((await canCreateApp(db, "org-missing")).allowed).toBe(false);
	});

	it("rejects an organization without a billing account", async () => {
		const db = await setup();
		await seedOrganization(db, { id: "org-no-billing" });
		expect((await canCreateApp(db, "org-no-billing")).allowed).toBe(false);
	});

	it.each(["cancelled", "past_due", "suspended"] as const)(
		"rejects a %s subscription",
		async (status) => {
			const db = await setup();
			const plan = await seedPlan(db, "growth");
			await seedOrganization(db, { id: "org-status" });
			await seedBillingAccount(db, {
				organizationId: "org-status",
				planVersionId: plan,
				status,
			});
			expect((await canCreateApp(db, "org-status")).allowed).toBe(false);
		},
	);

	it("rejects a trial whose period has ended", async () => {
		const db = await setup();
		const plan = await seedPlan(db, "starter");
		await seedOrganization(db, { id: "org-expired-trial" });
		await seedBillingAccount(db, {
			organizationId: "org-expired-trial",
			planVersionId: plan,
			status: "trial",
			periodEnd: PAST,
		});
		expect((await canCreateApp(db, "org-expired-trial")).allowed).toBe(false);
	});

	it("allows a live trial under its app limit", async () => {
		const db = await setup();
		const plan = await seedPlan(db, "starter");
		await seedOrganization(db, { id: "org-trial" });
		await seedBillingAccount(db, {
			organizationId: "org-trial",
			planVersionId: plan,
			status: "trial",
			periodEnd: FUTURE,
		});
		expect(await canCreateApp(db, "org-trial")).toEqual({ allowed: true });
	});

	it("does not apply the trial expiry check to an active subscription", async () => {
		const db = await setup();
		const plan = await seedPlan(db, "starter");
		await seedOrganization(db, { id: "org-active-old-period" });
		await seedBillingAccount(db, {
			organizationId: "org-active-old-period",
			planVersionId: plan,
			status: "active",
			periodEnd: PAST,
		});
		expect(await canCreateApp(db, "org-active-old-period")).toEqual({
			allowed: true,
		});
	});

	it("blocks at the limit and reports the counts", async () => {
		const db = await setup();
		const plan = await seedPlan(db, "growth");
		await seedOrganization(db, {
			id: "org-at-limit",
			appsCount: 3,
			features: { maxApps: 3 },
		});
		await seedBillingAccount(db, {
			organizationId: "org-at-limit",
			planVersionId: plan,
			status: "active",
		});
		expect(await canCreateApp(db, "org-at-limit")).toEqual({
			allowed: false,
			reason: expect.stringContaining("3/3"),
		});
	});

	it("allows one below an override even when the plan default is exhausted", async () => {
		const db = await setup();
		const plan = await seedPlan(db, "starter");
		await seedOrganization(db, {
			id: "org-below-limit",
			appsCount: 2,
			features: { maxApps: 3 },
		});
		await seedBillingAccount(db, {
			organizationId: "org-below-limit",
			planVersionId: plan,
			status: "active",
		});
		expect(await canCreateApp(db, "org-below-limit")).toEqual({
			allowed: true,
		});
	});

	it("falls back to the plan's default limit when features are null", async () => {
		const db = await setup();
		const starter = await seedPlan(db, "starter");
		const growth = await seedPlan(db, "growth");
		await seedOrganization(db, {
			id: "org-starter-null",
			appsCount: 1,
			features: null,
		});
		await seedOrganization(db, {
			id: "org-growth-null",
			appsCount: 1,
			features: null,
		});
		await seedBillingAccount(db, {
			organizationId: "org-starter-null",
			planVersionId: starter,
			status: "active",
		});
		await seedBillingAccount(db, {
			organizationId: "org-growth-null",
			planVersionId: growth,
			status: "active",
		});

		expect((await canCreateApp(db, "org-starter-null")).allowed).toBe(false);
		expect(await canCreateApp(db, "org-growth-null")).toEqual({
			allowed: true,
		});
	});
});

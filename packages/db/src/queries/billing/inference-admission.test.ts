import { type DbClient } from "@tedix/db/client";
import {
	billingAccounts,
	billingInferencePolicies,
	billingPlanVersions,
	organizations,
	tedis,
} from "../../schema-pg/core";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { getInferenceAdmissionReads } from "./inference-admission";

const AT = "2026-01-01T00:00:00.000Z";

async function seed(db: DbClient) {
	await db
		.insert(organizations)
		.values({ id: "org-1", name: "Org", slug: "org" });
	await db.insert(billingPlanVersions).values({
		id: "plan-1",
		planKey: "growth",
		version: 1,
		status: "active",
		name: "Growth",
		includedMonthlyCredits: 15000,
		maxTedis: 5,
		maxCronJobsPerTedi: 5,
		maxIterationsPerTask: 50,
		effectiveAt: AT,
		createdAt: AT,
	});
	await db.insert(billingAccounts).values({
		organizationId: "org-1",
		planVersionId: "plan-1",
		status: "active",
		billingMode: "stripe",
		periodStart: AT,
		periodEnd: "2027-01-01T00:00:00.000Z",
		createdAt: AT,
		updatedAt: AT,
	});
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "tedi-1",
		organizationId: "org-1",
		name: "Tedi",
		slug: "tedi",
	});
	await db.insert(billingInferencePolicies).values({
		id: "policy-1",
		organizationId: "org-1",
		scope: "tedi",
		subjectKey: "tedi-1",
		tediId: "tedi-1",
		allowedModelTiers: ["economy"],
	});
}

async function setup() {
	const rounds = { count: 0 };
	const fixture = await createMigratedPostgres({
		onBatch: () => rounds.count++,
	});
	await seed(fixture.db);
	return { db: fixture.db, rounds, close: fixture.close };
}

describe("batched inference admission reads", () => {
	let fixture: Awaited<ReturnType<typeof setup>>;
	beforeAll(async () => {
		fixture = await setup();
	}, 60_000);
	afterAll(() => fixture?.close());

	it("includes scoped tedi policy and plan reads in one batch", async () => {
		fixture.rounds.count = 0;
		const reads = await getInferenceAdmissionReads(
			fixture.db,
			"org-1",
			"tedi-1",
			{ billingPlan: true },
		);
		expect(reads.policies).toMatchObject({
			tediFound: true,
			tedi: { allowedModelTiers: ["economy"] },
		});
		expect(reads.billingPlan?.id).toBe("plan-1");
		expect(fixture.rounds.count).toBe(1);
	});

	it("reports an organization with no billing account as unentitled", async () => {
		await expect(
			getInferenceAdmissionReads(fixture.db, "org-missing", "tedi-1"),
		).resolves.toEqual({ entitlement: null, policies: null });
	});
});

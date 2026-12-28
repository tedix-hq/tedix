import { type DbClient } from "@tedix/db/client";
import { organizations } from "../../schema-pg/tables/access";
import {
	billingAccounts,
	billingInferencePolicies,
	billingPlanVersions,
} from "../../schema-pg/tables/billing";
import { tedis } from "../../schema-pg/tables/tedis";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { getOrganizationResidencyPolicy } from "../data-residency";
import { getModelCatalogConfig } from "../model-catalog";
import { getOrganizationRunnerPolicy } from "../runner-policy";
import { getInferenceAdmissionReads } from "./inference-admission";
import { startInferenceReads } from "./inference-reads";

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

	it.each([
		["in one round trip", false],
		["one by one after the combined read failed", true],
	])("gives a model call every admission value %s", async (_label, fails) => {
		const { db } = fixture;
		const settled = (value: Promise<unknown>) =>
			value.then(
				(result) => result,
				(error: Error) => error.name,
			);
		const expected = {
			runnerPolicy: await getOrganizationRunnerPolicy(db, "org-1"),
			catalog: await settled(getModelCatalogConfig(db, "org-1")),
			admission: await getInferenceAdmissionReads(db, "org-1", "tedi-1", {
				billingPlan: true,
			}),
		};
		if (fails)
			vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("connection lost"));
		fixture.rounds.count = 0;
		const reads = startInferenceReads(db, {
			organizationId: "org-1",
			tediId: "tedi-1",
			idempotencyKey: "call-1",
			billingPlan: true,
		});
		expect({
			runnerPolicy: await reads.runnerPolicy,
			catalog: await settled(reads.catalog),
			admission: await reads.admission,
		}).toEqual(expected);
		expect(await reads.execution).toBeNull();
		expect(await getOrganizationResidencyPolicy(db, "org-1")).toBeNull();
		expect(fixture.rounds.count).toBe(1);
	});
});

import { DatabaseSync } from "node:sqlite";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import {
	billingAccounts,
	billingInferencePolicies,
	billingPlanVersions,
	organizations,
	tedis,
} from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { getInferenceAdmissionReads } from "./inference-admission";

const AT = "2026-01-01T00:00:00.000Z";

async function seed(db: DbClient) {
	await db
		.insert(coreTable(db, organizations))
		.values({ id: "org-1", name: "Org", slug: "org" });
	await db.insert(coreTable(db, billingPlanVersions)).values({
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
	await db.insert(coreTable(db, billingAccounts)).values({
		organizationId: "org-1",
		planVersionId: "plan-1",
		status: "active",
		billingMode: "stripe",
		periodStart: AT,
		periodEnd: "2027-01-01T00:00:00.000Z",
		createdAt: AT,
		updatedAt: AT,
	});
	await db.insert(coreTable(db, tedis)).values({
		id: "tedi-1",
		organizationId: "org-1",
		name: "Tedi",
		slug: "tedi",
	});
	await db.insert(coreTable(db, billingInferencePolicies)).values({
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

// The D1 facade rejects explicit transactions and duplicate batch column names.
it("builds the same admission batch as a valid D1 batch", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec("PRAGMA foreign_keys = OFF;");
		sqlite.exec(
			schemaDdl(
				organizations,
				tedis,
				billingPlanVersions,
				billingAccounts,
				billingInferencePolicies,
			),
		);
		const db = createDbClient(createD1Facade(sqlite));
		await seed(db);
		const reads = await getInferenceAdmissionReads(db, "org-1", "tedi-1", {
			billingPlan: true,
		});
		expect(reads.policies?.tediFound).toBe(true);
		expect(reads.billingPlan?.id).toBe("plan-1");
	} finally {
		sqlite.close();
	}
});

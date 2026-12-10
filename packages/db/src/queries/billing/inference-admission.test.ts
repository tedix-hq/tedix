import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import {
	billingAccounts,
	billingInferencePolicies,
	billingPlanVersions,
	billingUsageReservations,
	organizations,
	tedis,
} from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it } from "vite-plus/test";
import { getInferenceAdmissionReads } from "./inference-admission";

/**
 * The D1 facade rejects explicit transactions and duplicate batch column names.
 */
function setup() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			organizations,
			tedis,
			billingPlanVersions,
			billingAccounts,
			billingInferencePolicies,
			billingUsageReservations,
		),
	);
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Org', 'org');
		INSERT INTO billing_plan_versions (
			id, plan_key, version, status, name, included_monthly_credits,
			max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task,
			effective_at, created_at
		) VALUES (
			'plan-1', 'growth', 1, 'active', 'Growth', 15000, 5, 5, 50,
			'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
		);
		INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode, period_start,
			period_end, created_at, updated_at
		) VALUES (
			'org-1', 'plan-1', 'active', 'stripe', '2026-01-01T00:00:00.000Z',
			'2027-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
			'2026-01-01T00:00:00.000Z'
		);
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi-1', 'org-1', 'Tedi', 'tedi');
	`);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

describe("batched inference admission reads", () => {
	it("includes scoped tedi policy and reservation reads in one batch", async () => {
		const { db } = setup();
		const reads = await getInferenceAdmissionReads(db, "org-1", "tedi-1", {
			idempotencyKey: "tedi-inference",
		});
		expect(reads.policies).toMatchObject({ tediFound: true });
		expect(reads.reservationPreflight?.plan?.id).toBe("plan-1");
	});

	it("reports an organization with no billing account as unentitled", async () => {
		const { db } = setup();
		await expect(
			getInferenceAdmissionReads(db, "org-missing", "tedi-1"),
		).resolves.toEqual({ entitlement: null, policies: null });
	});
});

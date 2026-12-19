import { describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { workAttempts } from "../../schema/work-attempts";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getAuthoritativeWorkItemAttempt } from "./attempt-authority";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";

describe("historical Attempt reads", () => {
	it("reads a settled external Attempt without conferring live authority and keeps tenant and Work fences", async ({
		onTestFinished,
	}) => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		// Seed a settled historical Attempt without replaying its admission.
		await engine.exec(`
			ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard;
			INSERT INTO organizations(id,name,slug) VALUES('org','Example','example');
			INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision)
			VALUES('work','org','Work','2026-01-01T00:00:00.000Z','test');
		`);
		await db.insert(coreTable(db, workAttempts)).values({
			id: "attempt",
			orgId: "org",
			workItemId: "work",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "session",
			externalSessionKey: "codex:old",
			runtimeState: "finished",
			outcome: "succeeded",
			attemptNumber: 1,
			startedAt: "2026-01-01T00:00:00.000Z",
			heartbeatAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2026-01-01T01:00:00.000Z",
			finishedAt: "2026-01-01T00:30:00.000Z",
		});
		await engine.exec(
			"ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_insert_guard",
		);
		const scope = { orgId: "org", workItemId: "work", attemptId: "attempt" };
		expect(await getRecordedWorkItemAttempt(db, scope)).toMatchObject({
			id: "attempt",
			outcome: "succeeded",
		});
		expect(
			await getRecordedWorkItemAttempt(db, { ...scope, orgId: "foreign" }),
		).toBeNull();
		expect(
			await getRecordedWorkItemAttempt(db, {
				...scope,
				workItemId: "foreign",
			}),
		).toBeNull();
		await expect(
			getAuthoritativeWorkItemAttempt(db, {
				...scope,
				externalSessionKey: "codex:old",
			}),
		).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
	});
});

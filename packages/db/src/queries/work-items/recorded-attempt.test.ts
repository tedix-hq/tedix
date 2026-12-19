import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { workAttempts } from "../../schema/work-attempts";
import { getAuthoritativeWorkItemAttempt } from "./attempt-authority";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";

describe("historical Attempt reads", () => {
	it("reads a settled external Attempt without conferring live authority and keeps tenant and Work fences", async () => {
		const sqlite = createMigratedSqlite();
		// Seed a settled historical Attempt without replaying its admission.
		sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		sqlite.exec(
			"INSERT INTO organizations(id,name,slug) VALUES('org','Example','example'); INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES('work','org','Work','2026-01-01T00:00:00.000Z','test');",
		);
		const db = createDbQueryClient(createD1Facade(sqlite));
		await db.insert(workAttempts).values({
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

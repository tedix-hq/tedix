import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { createMigratedPostgres } from "../../test/test-postgres";
import { pauseWorkItemAttempt, resumeWorkItemAttempt } from "./attempt-pause";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";

const NOW = "2026-10-01T00:00:00.000Z";
const PAUSED_AT = "2026-10-01T00:10:00.000Z";
const RESUMED_AT = "2026-10-01T05:00:00.000Z";
const WORK = "22222222-2222-4222-8222-222222222222";
const ATTEMPT = "11111111-1111-4111-8111-111111111111";
const ADMISSION = "33333333-3333-4333-8333-333333333333";
const HOLDER = { type: "tedi" as const, id: "worker" };
const target = { orgId: "org", workItemId: WORK, attemptId: ATTEMPT };

/** One running Attempt admitted for the fixture Work under the real guards. */
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org'), ('foreign','Foreign','foreign');
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active');
		INSERT INTO work_items (id,org_id,title,disposition,created_at,admission_spec_revision)
		VALUES ('${WORK}','org','Fixture','accepted','${NOW}','spec');
		INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('${ADMISSION}','org','${WORK}',1,'spec','tedi','worker','admitted','${NOW}','2026-10-01T01:00:00.000Z','${NOW}');
	`);
	const insert = `
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,
			 attempt_number,started_at,heartbeat_at,expires_at,metadata)
		VALUES ($1,$2,'${WORK}','org','tedi','worker','running',1,'${NOW}','${NOW}','2026-10-01T01:00:00.000Z','{"caller":"kept"}');
	`;
	await engine.query(insert, [ATTEMPT, ADMISSION]);
	return { db, engine, insert };
}

const pause = (db: DbQueryClient, orgId = target.orgId) =>
	pauseWorkItemAttempt(db, {
		...target,
		orgId,
		requester: { type: "tedi", id: "worker" },
		holder: HOLDER,
		reason: "Urgent Work needs the machine slot",
		pausedAt: PAUSED_AT,
	});

const resume = (
	db: DbQueryClient,
	executor: { type: "tedi"; id: string } = HOLDER,
) =>
	resumeWorkItemAttempt(db, {
		...target,
		executor,
		leaseTtlMs: 5 * 60_000,
		resumedAt: RESUMED_AT,
	});

describe("pausing and resuming an Attempt", () => {
	it("rejects a running Attempt without an admission at the database fence", async () => {
		const { engine, insert } = await fixture();
		await expect(
			engine.query(insert, ["44444444-4444-4444-8444-444444444444", null]),
		).rejects.toThrow(/admission/i);
		expect((await engine.query("SELECT id FROM work_attempts")).rows).toEqual([
			{ id: ATTEMPT },
		]);
	});

	it("keeps the same Attempt through a pause, refuses heartbeats, and resumes it", async () => {
		const { engine, db } = await fixture();
		const paused = await pause(db);
		expect(paused.attempt).toMatchObject({
			id: ATTEMPT,
			runtimeState: "waiting",
			outcome: null,
			finishedAt: null,
			expiresAt: "2026-10-02T00:10:00.000Z",
		});
		expect(paused.attempt.metadata.caller).toBe("kept");
		expect(paused.pause).toMatchObject({
			reason: "Urgent Work needs the machine slot",
			workItemVersion: 1,
		});
		await expect(
			heartbeatWorkItemAttempt(db, {
				...target,
				executor: HOLDER,
				heartbeatAt: "2026-10-01T00:20:00.000Z",
				leaseTtlMs: 5 * 60_000,
			}),
		).rejects.toThrow(/ATTEMPT_PAUSED/);
		// No settled or extra Attempt: nothing counts toward the failure limit.
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM work_attempts WHERE work_item_id=$1 AND outcome IS NOT NULL",
					[WORK],
				)
			).rows,
		).toEqual([{ n: 0 }]);

		const resumed = await resume(db);
		expect(resumed.attempt).toMatchObject({
			id: ATTEMPT,
			runtimeState: "running",
			heartbeatAt: RESUMED_AT,
			expiresAt: "2026-10-01T05:05:00.000Z",
		});
		expect(resumed.pause.resumedAt).toBe(RESUMED_AT);
		expect(
			(
				await engine.query(
					"SELECT event_type FROM work_events WHERE attempt_id=$1 ORDER BY occurred_at",
					[ATTEMPT],
				)
			).rows,
		).toEqual([
			{ event_type: "attempt.paused" },
			{ event_type: "attempt.resumed" },
		]);
		await expect(
			heartbeatWorkItemAttempt(db, {
				...target,
				executor: HOLDER,
				heartbeatAt: "2026-10-01T05:01:00.000Z",
				leaseTtlMs: 5 * 60_000,
			}),
		).resolves.toMatchObject({ runtimeState: "running" });
	});

	it("refuses to resume after the Work version changed", async () => {
		const { engine, db } = await fixture();
		await pause(db);
		await engine.exec(
			`UPDATE work_items SET version = version + 1 WHERE id='${WORK}'`,
		);
		await expect(resume(db)).rejects.toThrow(/WORK_VERSION_CHANGED/);
		expect(
			(
				await engine.query(
					"SELECT runtime_state FROM work_attempts WHERE id=$1",
					[ATTEMPT],
				)
			).rows,
		).toEqual([{ runtime_state: "waiting" }]);
	});

	it("fences pause and resume to the Attempt's own executor", async () => {
		const { db, engine } = await fixture();
		await expect(pause(db, "foreign")).rejects.toThrow();
		expect(
			(await engine.query("SELECT runtime_state FROM work_attempts")).rows,
		).toEqual([{ runtime_state: "running" }]);
		await expect(
			pauseWorkItemAttempt(db, {
				...target,
				requester: { type: "tedi", id: "intruder" },
				holder: { type: "tedi", id: "intruder" },
				reason: "Not mine",
				pausedAt: PAUSED_AT,
			}),
		).rejects.toThrow(/held by another executor/);
		await pause(db);
		await expect(pause(db)).rejects.toThrow(/already paused/);
		expect(
			(
				await engine.query(
					"SELECT event_type FROM work_events WHERE attempt_id=$1",
					[ATTEMPT],
				)
			).rows,
		).toEqual([{ event_type: "attempt.paused" }]);
		await expect(resume(db, { type: "tedi", id: "intruder" })).rejects.toThrow(
			/STALE_ATTEMPT/,
		);
	});
});

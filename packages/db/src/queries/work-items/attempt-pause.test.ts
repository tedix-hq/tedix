import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { pauseWorkItemAttempt, resumeWorkItemAttempt } from "./attempt-pause";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";

const NOW = "2026-10-01T00:00:00.000Z";
const PAUSED_AT = "2026-10-01T00:10:00.000Z";
const RESUMED_AT = "2026-10-01T05:00:00.000Z";
const WORK = "22222222-2222-4222-8222-222222222222";
const ATTEMPT = "11111111-1111-4111-8111-111111111111";
const HOLDER = { type: "tedi" as const, id: "worker" };
const target = { orgId: "org", workItemId: WORK, attemptId: ATTEMPT };

/** One running Attempt admitted for the fixture Work under the real guards. */
function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active');
		INSERT INTO work_items (id,org_id,title,disposition,created_at,admission_spec_revision)
		VALUES ('${WORK}','org','Fixture','accepted','${NOW}','spec');
		INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('33333333-3333-4333-8333-333333333333','org','${WORK}',1,'spec','tedi','worker','admitted','${NOW}','2026-10-01T01:00:00.000Z','${NOW}');
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,
			 attempt_number,started_at,heartbeat_at,expires_at,metadata)
		VALUES ('${ATTEMPT}','33333333-3333-4333-8333-333333333333','${WORK}','org','tedi','worker','running',1,'${NOW}','${NOW}','2026-10-01T01:00:00.000Z','{"caller":"kept"}');
	`);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

const pause = (db: ReturnType<typeof fixture>["db"]) =>
	pauseWorkItemAttempt(db, {
		...target,
		requester: { type: "tedi", id: "worker" },
		holder: HOLDER,
		reason: "Urgent Work needs the machine slot",
		pausedAt: PAUSED_AT,
	});

const resume = (
	db: ReturnType<typeof fixture>["db"],
	executor: { type: "tedi"; id: string } = HOLDER,
) =>
	resumeWorkItemAttempt(db, {
		...target,
		executor,
		leaseTtlMs: 5 * 60_000,
		resumedAt: RESUMED_AT,
	});

describe("pausing and resuming an Attempt", () => {
	it("keeps the same Attempt through a pause, refuses heartbeats, and resumes it", async () => {
		const { sqlite, db } = fixture();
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
			sqlite
				.prepare(
					"SELECT count(*) AS n FROM work_attempts WHERE work_item_id=? AND outcome IS NOT NULL",
				)
				.get(WORK),
		).toEqual({ n: 0 });

		const resumed = await resume(db);
		expect(resumed.attempt).toMatchObject({
			id: ATTEMPT,
			runtimeState: "running",
			heartbeatAt: RESUMED_AT,
			expiresAt: "2026-10-01T05:05:00.000Z",
		});
		expect(resumed.pause.resumedAt).toBe(RESUMED_AT);
		expect(
			sqlite
				.prepare(
					"SELECT event_type FROM work_events WHERE attempt_id=? ORDER BY occurred_at",
				)
				.all(ATTEMPT),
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
		const { sqlite, db } = fixture();
		await pause(db);
		sqlite.exec(
			`UPDATE work_items SET version = version + 1 WHERE id='${WORK}'`,
		);
		await expect(resume(db)).rejects.toThrow(/WORK_VERSION_CHANGED/);
		expect(
			sqlite
				.prepare("SELECT runtime_state FROM work_attempts WHERE id=?")
				.get(ATTEMPT),
		).toEqual({ runtime_state: "waiting" });
	});

	it("fences pause and resume to the Attempt's own executor", async () => {
		const { db } = fixture();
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
		await expect(resume(db, { type: "tedi", id: "intruder" })).rejects.toThrow(
			/STALE_ATTEMPT/,
		);
	});
});

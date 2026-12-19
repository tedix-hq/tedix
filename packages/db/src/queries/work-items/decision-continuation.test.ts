import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { recordWorkDecisionContinuation } from "./decision-continuation";
import { findAgentApprovalWork } from "@tedix/db/queries/work-items/attempt-reads";

it("preserves the Work version, admission fence, executor, and terminal Work while advancing each decision once", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision,metadata)
		VALUES('work','org','Cleanup','accepted','2026-11-01','fence','{"executor":"codex"}'),
		('closed','org','Done','completed','2026-11-01','closed-fence','{}')`);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const signal = {
		orgId: "org",
		workItemId: "work",
		kind: "answer" as const,
		requestId: "request",
		responseId: "response",
		at: "2026-11-13T12:00:00.000Z",
	};
	expect(await recordWorkDecisionContinuation(db, signal)).toHaveLength(1);
	expect(await recordWorkDecisionContinuation(db, signal)).toHaveLength(0);
	expect(
		await recordWorkDecisionContinuation(db, {
			...signal,
			responseId: "older",
			at: "2026-11-12T12:00:00.000Z",
		}),
	).toHaveLength(0);
	expect(
		await recordWorkDecisionContinuation(db, { ...signal, orgId: "foreign" }),
	).toHaveLength(0);
	expect(
		await recordWorkDecisionContinuation(db, {
			...signal,
			workItemId: "closed",
		}),
	).toHaveLength(0);
	const row = sqlite
		.prepare(
			"SELECT version,admission_spec_revision,metadata FROM work_items WHERE id='work'",
		)
		.get()!;
	expect(row.version).toBe(1);
	expect(row.admission_spec_revision).toBe("fence");
	expect(JSON.parse(String(row.metadata))).toEqual({
		executor: "codex",
		decisionContinuation: {
			kind: "answer",
			requestId: "request",
			responseId: "response",
			at: signal.at,
		},
	});
});

it("links an agent request only to its unique live exact-session Attempt", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Stage Attempt rows the read must reject, without the admission lifecycle.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		DROP TRIGGER work_attempt_admission_update_guard;`);
	sqlite.exec(
		`INSERT INTO work_items(id,org_id,title,disposition,accountable_owner_type,accountable_owner_id,reviewer_type,reviewer_id,created_at,admission_spec_revision) VALUES('work','org','Approval','accepted','user','owner','user','reviewer','2026-11-13','test'),('work-2','org','Other','accepted','user','other-owner',NULL,NULL,'2026-11-13','test')`,
	);
	sqlite.exec(`INSERT INTO work_attempts(id,org_id,work_item_id,admission_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
		VALUES('attempt','org','work','admission','external_agent','agent','session','codex:session','running',1,'2026-11-13','2026-11-13','2026-11-14')`);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const p = {
		orgId: "org",
		principalId: "agent",
		externalSessionKey: "codex:session",
		now: "2026-11-13T12:00:00.000Z",
	};
	expect(await findAgentApprovalWork(db, p)).toEqual({
		workItemId: "work",
		attemptId: "attempt",
		accountableOwnerType: "user",
		accountableOwnerId: "owner",
		reviewerType: "user",
		reviewerId: "reviewer",
	});
	expect(
		await findAgentApprovalWork(db, { ...p, externalSessionKey: "other" }),
	).toBeUndefined();
	expect(
		await findAgentApprovalWork(db, { ...p, orgId: "foreign" }),
	).toBeUndefined();
	expect(
		await findAgentApprovalWork(db, { ...p, now: "2026-11-15" }),
	).toBeUndefined();
	sqlite.exec(`INSERT INTO work_attempts(id,org_id,work_item_id,admission_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
		VALUES('second','org','work-2','admission-2','external_agent','agent','session','codex:session','running',2,'2026-11-13','2026-11-13','2026-11-14')`);
	expect(await findAgentApprovalWork(db, p)).toBeUndefined();
	sqlite.exec("DELETE FROM work_attempts WHERE id='second'");
	sqlite.exec(
		"UPDATE work_attempts SET runtime_state='finished', finished_at='2026-11-13', outcome='succeeded'",
	);
	expect(await findAgentApprovalWork(db, p)).toBeUndefined();
	sqlite.exec(
		"UPDATE work_attempts SET runtime_state='running', finished_at=NULL, outcome=NULL, admission_id=NULL",
	);
	expect(await findAgentApprovalWork(db, p)).toBeUndefined();
	sqlite.exec("UPDATE work_attempts SET admission_id='admission'");
	sqlite.exec(
		"UPDATE work_attempts SET runtime_state='cancelled', finished_at='2026-11-13', outcome='cancelled'",
	);
	expect(await findAgentApprovalWork(db, p)).toBeUndefined();
});

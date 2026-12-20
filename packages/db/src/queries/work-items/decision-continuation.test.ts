import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { recordWorkDecisionContinuation } from "./decision-continuation";
import { findAgentApprovalWork } from "@tedix/db/queries/work-items/attempt-reads";

it("preserves the Work version, admission fence, executor, and terminal Work while advancing each decision once", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org');
		INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision,metadata)
		VALUES('work','org','Cleanup','accepted','2026-11-01','fence','{"executor":"codex"}'),
		('closed','org','Done','completed','2026-11-01','closed-fence','{}')`);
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
	const {
		rows: [row],
	} = await engine.query<{
		version: string;
		admission_spec_revision: string;
		metadata: unknown;
	}>(
		"SELECT version,admission_spec_revision,metadata FROM work_items WHERE id='work'",
	);
	expect(Number(row?.version)).toBe(1);
	expect(row?.admission_spec_revision).toBe("fence");
	expect(row?.metadata).toEqual({
		executor: "codex",
		decisionContinuation: {
			kind: "answer",
			requestId: "request",
			responseId: "response",
			at: signal.at,
		},
	});
});

it("links an agent request only to its unique live exact-session Attempt on Postgres", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org'), ('foreign','Other','other');
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('agent','org','agent','Agent','api_key','fixture-key','system','fixture');
		INSERT INTO external_agent_sessions
			(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES ('session','org','agent','codex:session','codex','1','fixture','fixture','1','verified','2026-11-13','2026-11-13');
		INSERT INTO work_items
			(id,org_id,title,disposition,accountable_owner_type,accountable_owner_id,reviewer_type,reviewer_id,created_at,admission_spec_revision)
		VALUES
			('work','org','Approval','accepted','user','owner','user','reviewer','2026-11-13','test'),
			('work-2','org','Other','accepted','user','other-owner',NULL,NULL,'2026-11-13','test');
	`);
	const start = async (id: string, workItemId: string) => {
		await engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
			VALUES ($1,'org',$2,1,'test','external_agent','agent','session','codex:session','admitted','2026-11-13','2026-11-14','2026-11-13')`,
			[`admission-${id}`, workItemId],
		);
		await engine.query(
			`INSERT INTO work_attempts
				(id,admission_id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES ($1,$2,$3,'org','external_agent','agent','session','codex:session','running',1,'2026-11-13','2026-11-13','2026-11-14')`,
			[id, `admission-${id}`, workItemId],
		);
	};
	await start("attempt", "work");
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
		await findAgentApprovalWork(db, { ...p, now: "2026-11-14" }),
	).toBeUndefined();
	await start("second", "work-2");
	expect(await findAgentApprovalWork(db, p)).toBeUndefined();
	await engine.exec(`
		UPDATE work_attempts SET runtime_state='finished', finished_at='2026-11-13T11:00:00.000Z', outcome='succeeded', version=version+1 WHERE id='second';
		UPDATE work_attempts SET runtime_state='cancelled', finished_at='2026-11-13T11:00:00.000Z', outcome='cancelled', version=version+1 WHERE id='attempt';
	`);
	expect(await findAgentApprovalWork(db, p)).toBeUndefined();
});

it("rejects deliberately malformed and terminal historical attempts on D1", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	// These historical rows predate the admission lifecycle.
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

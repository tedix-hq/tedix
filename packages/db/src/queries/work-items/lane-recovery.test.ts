import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { recoverStuckLaneWork } from "./lane-recovery";

const now = "2026-12-09T12:00:00.000Z";
const old = "2026-12-01T12:00:00.000Z";

function fixture(risk = "low") {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m-owner','org-acme','owner','owner','owner@example.test','owner','active');`);
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,created_at,updated_at,disposition,version,project_id,acceptance_contract,metadata,executor_type,executor_id,dispatch_state,admission_spec_revision,risk_level,accountable_owner_type,accountable_owner_id) VALUES('work','org-acme','Fix widget',?,?,'accepted',3,'project',?,'{}','external_agent','codex','ready','test',?,'user','owner')",
		)
		.run(old, old, JSON.stringify({ version: 1, doneLooksLike: "ok" }), risk);
	const attempt = (n: number) =>
		sqlite
			.prepare(
				"INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,outcome,executor_type,executor_id,executor_session_id,started_at,heartbeat_at,finished_at,metadata) VALUES(?,?,?,?,'failed','failed','external_agent','agent','session',?,?,?,?)",
			)
			.run(
				`attempt-${n}`,
				"org-acme",
				"work",
				n,
				old,
				old,
				old,
				JSON.stringify({ dispatchVersion: 3, failureSource: "agent" }),
			);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)), attempt };
}

it("grants one more run after the failure limit, then asks the owner once", async () => {
	const { sqlite, db, attempt } = fixture();
	attempt(1);
	attempt(2);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 1,
		laneFailureQuestions: 0,
	});
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 0,
		laneFailureQuestions: 0,
	});
	attempt(3);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 0,
		laneFailureQuestions: 1,
	});
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneFailureQuestions: 0,
	});
	expect(
		sqlite.prepare("SELECT target_id, kind FROM work_interactions").all(),
	).toEqual([{ target_id: "owner", kind: "question" }]);
});

it("leaves high-risk Work alone", async () => {
	const { db, attempt } = fixture("high");
	attempt(1);
	attempt(2);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		laneRerouted: 0,
	});
});

it("releases a reasonless plan hold after 24 hours but keeps one with a reason", async () => {
	const { sqlite, db } = fixture();
	sqlite.exec(
		`UPDATE work_items SET dispatch_state='held', metadata='{"laneDispatch":{"reason":"Wait for LEAD"}}'`,
	);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 0,
	});
	sqlite.exec(`UPDATE work_items SET metadata='{"laneDispatch":{}}'`);
	expect(await recoverStuckLaneWork(db, now)).toMatchObject({
		lanePlanHoldsReleased: 1,
	});
	expect(sqlite.prepare("SELECT dispatch_state FROM work_items").get()).toEqual(
		{ dispatch_state: "ready" },
	);
});

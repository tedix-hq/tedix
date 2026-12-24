import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { notifyStoppedLanes } from "./lane-stop-notices";

const AT = "2026-10-17T12:00:00.000Z";

// Paging, retry, replay, tenant and superseded lanes: lane-lifecycle.test.ts.
it("notices an expired lane but not an ordinary Attempt or completed Work", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	// Table shapes only: admission fencing is not under test.
	await engine.exec("SET session_replication_role = replica");
	await engine.exec(`
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('agent','org-example','agent','Worker','owner_user','user-example','user','user-example');
	`);
	const expire = async (id: string, disposition: string, metadata: object) => {
		await engine.query(
			"INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at) VALUES ($1,'org-example','Example',$2,'test',$3)",
			[id, disposition, AT],
		);
		await engine.query(
			"INSERT INTO work_attempts (id,org_id,work_item_id,attempt_number,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,started_at,heartbeat_at,expires_at,finished_at,metadata) VALUES ($1,'org-example',$1,1,'external_agent','agent',$1,$1,'expired','expired',$2,$2,$2,$2,$3)",
			[id, AT, metadata],
		);
		await engine.query(
			"INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,occurred_at) VALUES ($1,'org-example',$1,$1,'attempt.expired','system','tedix',$2)",
			[id, AT],
		);
	};
	await expire("lane", "accepted", { lane: true });
	await expire("ordinary", "accepted", {});
	await expire("completed", "completed", { lane: true });

	await notifyStoppedLanes(db, AT);
	expect(
		(await engine.query("SELECT id FROM work_interactions ORDER BY id")).rows,
	).toEqual([{ id: "lane" }]);
});

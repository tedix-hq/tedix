import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { settleLapsedChecks } from "./lapsed-check-settlement";

it("completes high-risk Work whose Check lapsed and keeps Work that still owes a Fix", async () => {
	const { engine, db, close } = await createMigratedPostgres();
	try {
		const due = "2026-12-10T00:00:00.000Z";
		await engine.exec(`
			INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org');
			INSERT INTO work_items(id,org_id,title,created_at,updated_at,accepted_at,disposition,risk_level,review_policy,
				handed_in_at,review_due_at,review_work_item_id,accountable_owner_type,accountable_owner_id,dispatch_state,admission_spec_revision)
			VALUES
				('lapsed','org','Lapsed','${due}','${due}','${due}','accepted','high','check','${due}','${due}','lapsed-check','user','owner','held','fixture-revision'),
				('fixing','org','Fixing','${due}','${due}','${due}','accepted','high','check','${due}','${due}','fixing-fix','user','owner','held','fixture-revision');
			INSERT INTO work_items(id,org_id,title,created_at,updated_at,accepted_at,disposition,risk_level,review_of_work_item_id,parent_work_item_id,metadata,dispatch_state,admission_spec_revision)
			VALUES
				('lapsed-check','org','Check: Lapsed','${due}','${due}','${due}','accepted','high','lapsed','lapsed','{"reviewStep":"check"}','ready','fixture-revision'),
				('fixing-fix','org','Fix: Fixing','${due}','${due}','${due}','accepted','high','fixing','fixing','{"reviewStep":"fix"}','ready','fixture-revision');
		`);

		expect(
			await settleLapsedChecks(db, "org", "2026-12-15T00:00:00.000Z"),
		).toBe(1);
		const { rows } = await engine.query<{ id: string; disposition: string }>(
			"SELECT id, disposition FROM work_items ORDER BY id",
		);
		expect(rows).toEqual([
			{ id: "fixing", disposition: "accepted" },
			{ id: "fixing-fix", disposition: "accepted" },
			{ id: "lapsed", disposition: "completed" },
			{ id: "lapsed-check", disposition: "cancelled" },
		]);
		const { rows: events } = await engine.query<{ actor_id: string }>(
			"SELECT actor_id FROM work_events WHERE work_item_id = 'lapsed' AND event_type = 'work.completed'",
		);
		expect(events).toEqual([{ actor_id: "check-deadline" }]);
	} finally {
		await close();
	}
}, 30_000);

it("completes low and medium Work with no Check open and keeps a Check still in time", async () => {
	const { engine, db, close } = await createMigratedPostgres();
	try {
		const at = "2026-12-10T00:00:00.000Z";
		const due = "2026-12-11T00:00:00.000Z";
		await engine.exec(`
			INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org');
			INSERT INTO work_items(id,org_id,title,created_at,updated_at,accepted_at,disposition,risk_level,review_policy,
				handed_in_at,review_due_at,review_work_item_id,accountable_owner_type,accountable_owner_id,dispatch_state,admission_spec_revision)
			VALUES
				('unassigned','org','Unassigned','${at}','${at}','${at}','accepted','low','none','${at}',NULL,NULL,'user','owner','held','fixture-revision'),
				('fixing','org','Fixing','${at}','${at}','${at}','accepted','medium','check','${at}','${due}','fixing-fix','user','owner','held','fixture-revision'),
				('checking','org','Checking','${at}','${at}','${at}','accepted','medium','check','${at}','${due}','checking-check','user','owner','held','fixture-revision'),
				('high','org','High','${at}','${at}','${at}','accepted','high','check','${at}',NULL,NULL,'user','owner','held','fixture-revision');
			INSERT INTO work_items(id,org_id,title,created_at,updated_at,accepted_at,disposition,risk_level,review_of_work_item_id,parent_work_item_id,metadata,dispatch_state,admission_spec_revision)
			VALUES
				('fixing-fix','org','Fix: Fixing','${at}','${at}','${at}','accepted','medium','fixing','fixing','{"reviewStep":"fix"}','ready','fixture-revision'),
				('checking-check','org','Check: Checking','${at}','${at}','${at}','accepted','medium','checking','checking','{"reviewStep":"check"}','ready','fixture-revision');
		`);

		expect(await settleLapsedChecks(db, "org", at)).toBe(2);
		const { rows } = await engine.query<{ id: string; disposition: string }>(
			"SELECT id, disposition FROM work_items ORDER BY id",
		);
		expect(rows).toEqual([
			{ id: "checking", disposition: "accepted" },
			{ id: "checking-check", disposition: "accepted" },
			{ id: "fixing", disposition: "completed" },
			{ id: "fixing-fix", disposition: "cancelled" },
			{ id: "high", disposition: "accepted" },
			{ id: "unassigned", disposition: "completed" },
		]);
	} finally {
		await close();
	}
}, 30_000);

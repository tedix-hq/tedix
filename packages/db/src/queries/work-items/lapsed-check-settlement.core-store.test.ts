import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { workItemRelations, workItems } from "../../schema-pg/tables/work";
import { createMigratedPostgres } from "../../test/test-postgres";
import { dependencyBlocks } from "./dependency-readiness";
import { settleLapsedChecks } from "./lapsed-check-settlement";

it("keeps high-risk Work open past its Check deadline, with dependents still released", async () => {
	const { engine, db, close } = await createMigratedPostgres();
	try {
		const due = "2026-12-10T00:00:00.000Z";
		await engine.exec(`
			INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org');
			INSERT INTO work_items(id,org_id,title,created_at,updated_at,accepted_at,disposition,risk_level,review_policy,
				handed_in_at,review_due_at,review_work_item_id,accountable_owner_type,accountable_owner_id,dispatch_state,admission_spec_revision)
			VALUES
				('lapsed','org','Lapsed','${due}','${due}','${due}','accepted','high','check','${due}','${due}','lapsed-check','user','owner','held','fixture-revision'),
				('dependent','org','Dependent','${due}','${due}','${due}','accepted','high','check',NULL,NULL,NULL,'user','owner','ready','fixture-revision');
			INSERT INTO work_items(id,org_id,title,created_at,updated_at,accepted_at,disposition,risk_level,review_of_work_item_id,parent_work_item_id,metadata,dispatch_state,admission_spec_revision)
			VALUES
				('lapsed-check','org','Check: Lapsed','${due}','${due}','${due}','accepted','high','lapsed','lapsed','{"reviewStep":"check","runBlock":{"version":1,"kind":"deploy","detail":"Waiting for Ship"}}','ready','fixture-revision');
			INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at)
			VALUES ('edge','org','lapsed','dependent','blocks','${due}');
		`);
		const state = async () =>
			(
				await engine.query(
					`SELECT id, disposition, version, review_work_item_id, review_due_at, metadata,
						(SELECT count(*)::int FROM work_attempts) AS runs,
						(SELECT count(*)::int FROM work_interactions) AS questions,
						(SELECT count(*)::int FROM tedi_approval_requests) AS cards
					FROM work_items ORDER BY id`,
				)
			).rows;
		const before = await state();

		expect(
			await settleLapsedChecks(db, "org", "2026-12-15T00:00:00.000Z"),
		).toBe(0);
		expect(await state()).toEqual(before);

		const holding = await db
			.select({ id: workItemRelations.id })
			.from(workItemRelations)
			.innerJoin(workItems, eq(workItems.id, workItemRelations.fromWorkItemId))
			.where(
				dependencyBlocks(
					db,
					{
						orgId: workItemRelations.orgId,
						fromId: workItemRelations.fromWorkItemId,
						toId: workItemRelations.toWorkItemId,
						metadata: workItemRelations.metadata,
					},
					workItems,
				),
			);
		expect(holding).toEqual([]);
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

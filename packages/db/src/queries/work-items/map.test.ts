import { describe, expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { readWorkMapSnapshot } from "./map";

const T0 = "2026-11-05T20:00:00.000Z";
const T1 = "2026-11-05T21:00:00.000Z";

describe("readWorkMapSnapshot", () => {
	it("withholds an excluded project's rows and reports its item ids", async ({
		onTestFinished,
	}) => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(`
			INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
			INSERT INTO projects(id,org_id,key,name,status,created_at) VALUES
				('p1','org','EU','EU','active','${T0}'),
				('p2','org','West','West','active','${T0}'),
				('private','org','REV','Reviews','active','${T0}');
		`);
		// A visible row may still point at a withheld parent.
		await engine.exec(`
			INSERT INTO work_items(id,org_id,title,disposition,parent_work_item_id,project_id,created_at,admission_spec_revision) VALUES
				('epic','org','Epic: EU data layout','accepted',NULL,'p1','${T0}','r1'),
				('re','org','Review epic','accepted',NULL,'private','${T0}','r1'),
				('c1','org','Seam','accepted','epic','p1','${T0}','r1'),
				('rc','org','Review candidate','proposed','re','private','${T0}','r1'),
				('cross','org','Outside child','accepted','re','p2','${T0}','r1'),
				('c2','org','Finished seam','completed','epic','p1','${T0}','r1'),
				('hidden','org','Private seam','accepted','epic','private','${T0}','r1'),
				('old','org','Finished epic','completed',NULL,'p1','${T0}','r1'),
				('c3','org','Finished child','completed','old','p1','${T0}','r1');
			INSERT INTO tedis(id,organization_id,name,display_name,slug)
				VALUES('assigned','org','Worker','My Tedi','worker');
			UPDATE work_items SET executor_type='tedi', executor_id='assigned', start_at='${T1}' WHERE id='c1';
			INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
				VALUES('group','org','Delivery','delivery','executing','system','tedix','${T0}','${T0}');
			INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at)
				VALUES('m1','org','group','c1','${T0}'),('m2','org','group','cross','${T0}'),
					('m3','org','group','rc','${T0}');
		`);
		const snapshot = await readWorkMapSnapshot(db, {
			orgId: "org",
			now: T1,
			excludeProjectId: "private",
		});

		expect(snapshot.items.map((row) => row.id).sort()).toEqual([
			"c1",
			"cross",
			"epic",
		]);
		expect(snapshot.items.find((row) => row.id === "c1")).toMatchObject({
			executorType: "tedi",
			tediName: "My Tedi",
			startAt: T1,
		});
		// Only parents of live Work, with the children the reader may see.
		expect(snapshot.epics).toMatchObject([
			{ id: "epic", childCounts: { accepted: 1, completed: 1 } },
		]);
		expect(snapshot.projects.map((row) => row.id).sort()).toEqual(["p1", "p2"]);
		expect(snapshot.excludedIds.sort()).toEqual(["hidden", "rc", "re"]);
		const visible = { orgId: "org", now: T1, excludeProjectId: "private" };
		const grouped = await readWorkMapSnapshot(db, {
			...visible,
			epicId: "group",
		});
		expect(grouped.items.map((row) => row.id).sort()).toEqual(["c1", "cross"]);
		const search = await readWorkMapSnapshot(db, {
			...visible,
			epicId: "group",
			titleContains: "OUTSIDE",
		});
		expect(search.items.map((row) => row.id)).toEqual(["cross"]);
		const ungrouped = await readWorkMapSnapshot(db, {
			...visible,
			withoutWorkGroup: true,
		});
		expect(ungrouped.items.map((row) => row.id)).toEqual(["epic"]);
	});
});

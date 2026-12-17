import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { readWorkMapSnapshot } from "./map";

const T0 = "2026-11-05T20:00:00.000Z";
const T1 = "2026-11-05T21:00:00.000Z";

describe("readWorkMapSnapshot", () => {
	it("withholds an excluded project's rows and reports its item ids", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite.exec(`
			INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
			INSERT INTO projects(id,org_id,key,name,status,created_at) VALUES
				('p1','org','EU','EU','active','${T0}'),
				('p2','org','West','West','active','${T0}'),
				('private','org','REV','Reviews','active','${T0}');
		`);
		const item = sqlite.prepare(
			"INSERT INTO work_items(id,org_id,title,disposition,parent_work_item_id,project_id,metadata,created_at,admission_spec_revision) VALUES(?,?,?,?,?,?,?,?,'r1')",
		);
		item.run(
			"epic",
			"org",
			"Epic: EU data layout",
			"accepted",
			null,
			"p1",
			"{}",
			T0,
		);
		item.run("c1", "org", "Seam", "accepted", "epic", "p1", "{}", T0);
		item.run("re", "org", "Review epic", "accepted", null, "private", "{}", T0);
		item.run(
			"rc",
			"org",
			"Review candidate",
			"proposed",
			"re",
			"private",
			"{}",
			T0,
		);
		// A visible row may still point at a withheld parent.
		item.run("cross", "org", "Outside child", "accepted", "re", "p2", "{}", T0);
		sqlite.exec(`
			INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
				VALUES('group','org','Delivery','delivery','executing','system','tedix','${T0}','${T0}');
			INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at)
				VALUES('m1','org','group','c1','${T0}'),('m2','org','group','cross','${T0}'),
					('m3','org','group','rc','${T0}');
		`);
		const db = createDbQueryClient(createD1Facade(sqlite));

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
		expect(snapshot.epics.map((row) => row.id)).toEqual(["epic"]);
		expect(snapshot.projects.map((row) => row.id).sort()).toEqual(["p1", "p2"]);
		expect(snapshot.excludedIds.sort()).toEqual(["rc", "re"]);
		expect(
			snapshot.childCounts.sort((a, b) => a.parentId.localeCompare(b.parentId)),
		).toEqual([
			{ parentId: "epic", disposition: "accepted", count: 1 },
			{ parentId: "re", disposition: "accepted", count: 1 },
		]);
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

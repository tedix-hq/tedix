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
		item.run("cross", "org", "Outside child", "accepted", "re", "p1", "{}", T0);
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
		expect(snapshot.projects.map((row) => row.id)).toEqual(["p1"]);
		expect(snapshot.excludedIds.sort()).toEqual(["rc", "re"]);
		expect(
			snapshot.childCounts.sort((a, b) => a.parentId.localeCompare(b.parentId)),
		).toEqual([
			{ parentId: "epic", disposition: "accepted", count: 1 },
			{ parentId: "re", disposition: "accepted", count: 1 },
		]);
	});
});

import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { getTodayProjectTotals } from "./today-project";

it("excludes private and foreign documents from the project's Today receipts", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		sqlite.exec(`
			INSERT INTO os_workspaces(id,organization_id,name,visibility,status,created_by_kind,created_by_id) VALUES
				('shared','org-1','Shared','org','active','user','person'),
				('private','org-1','Private','private','active','user','person');
			INSERT INTO os_workspace_projects(organization_id,workspace_id,project_id,status,created_by_kind,created_by_id) VALUES
				('org-1','shared','project','active','user','person'),
				('org-1','private','project','active','user','person');
		`);
		const insert = sqlite.prepare(`
			INSERT INTO workspace_output_index(
				id,organization_id,workspace_id,output_id,revision,revision_id,is_current,output_kind,title,status,
				output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at
			) VALUES (?,?,?,?,1,?,1,'document',?,'active','user','person',?,'user','person',?,?)
		`);
		const at = "2026-10-18 08:00:00";
		insert.run(
			"public",
			"org-1",
			"shared",
			"public",
			"public-r1",
			"Public",
			at,
			at,
			at,
		);
		insert.run(
			"private",
			"org-1",
			"private",
			"private",
			"private-r1",
			"Private",
			at,
			at,
			at,
		);
		insert.run(
			"foreign",
			"org-2",
			"shared",
			"foreign",
			"foreign-r1",
			"Foreign",
			at,
			at,
			at,
		);

		const totals = await getTodayProjectTotals(
			createDbClient(createD1Facade(sqlite)),
			{
				orgId: "org-1",
				projectId: "project",
				personId: "person",
				since: "2026-10-18T00:00:00.000Z",
				until: "2026-10-19T00:00:00.000Z",
				excludeOutputId: "today",
			},
		);
		expect(totals.documents).toBe(1);
		expect(JSON.parse(totals.receiptsJson)).toEqual([
			{
				id: "public",
				title: "Public",
				at: "2026-10-18T08:00:00.000Z",
				source: "/outputs/public",
			},
		]);
	} finally {
		sqlite.close();
	}
});

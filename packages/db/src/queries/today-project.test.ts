import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import {
	getTodayProjectTotals,
	getTodayProjectWorkCounts,
} from "./today-project";

it("excludes private and foreign documents from the project's Today receipts", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example'), ('org-2', 'Other', 'other');
			INSERT INTO projects (id, org_id, key, name, created_at, updated_at)
				VALUES ('project', 'org-1', 'project', 'Project', '2026-10-18', '2026-10-18');
			INSERT INTO os_workspaces(id,organization_id,name,visibility,status,created_by_kind,created_by_id) VALUES
				('shared','org-1','Shared','org','active','user','person'),
				('private','org-1','Private','private','active','user','person');
			INSERT INTO os_workspace_projects(id,organization_id,workspace_id,project_id,status,created_by_kind,created_by_id) VALUES
				('shared-link','org-1','shared','project','active','user','person'),
				('private-link','org-1','private','project','active','user','person');
		`);
	const insert = `
			INSERT INTO workspace_output_index(
				id,organization_id,workspace_id,output_id,revision,revision_id,is_current,output_kind,title,status,
				output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at
			) VALUES ($1,$2,$3,$4,1,$5,1,'document',$6,'active','user','person',$7,'user','person',$8,$9)
		`;
	const at = "2026-10-18 08:00:00";
	await engine.query(insert, [
		"public",
		"org-1",
		"shared",
		"public",
		"public-r1",
		"Public",
		at,
		at,
		at,
	]);
	await engine.query(insert, [
		"private",
		"org-1",
		"private",
		"private",
		"private-r1",
		"Private",
		at,
		at,
		at,
	]);
	await engine.query(insert, [
		"foreign",
		"org-2",
		"shared",
		"foreign",
		"foreign-r1",
		"Foreign",
		at,
		at,
		at,
	]);

	const totals = await getTodayProjectTotals(db, {
		orgId: "org-1",
		projectId: "project",
		personId: "person",
		since: "2026-10-18T00:00:00.000Z",
		until: "2026-10-19T00:00:00.000Z",
		excludeOutputId: "today",
	});
	expect(totals.documents).toBe(1);
	expect(JSON.parse(totals.receiptsJson)).toEqual([
		{
			id: "public",
			title: "Public",
			at: "2026-10-18T08:00:00.000Z",
			source: "/outputs/public",
		},
	]);
});

it("counts the area's Work timestamps in the day window, including mixed timestamp formats", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example'), ('outside', 'Outside', 'outside');
			INSERT INTO projects (id, org_id, key, name, created_at, updated_at)
				VALUES ('area', 'org', 'area', 'Area', '2026-10-18', '2026-10-18'),
					('other', 'org', 'other', 'Other', '2026-10-18', '2026-10-18');
			INSERT INTO work_items
				(id,org_id,title,disposition,project_id,work_kind,created_at,landed_at,completed_at,admission_spec_revision)
			VALUES
				('done','org','Done','completed','area','coding','2026-10-17T08:00:00Z','2026-10-18T02:00:00Z','2026-10-18T03:00:00.000Z','test'),
				('landed','org','Landed','accepted','area','coding','2026-10-18 00:00:00','2026-10-18T20:00:00.000Z',NULL,'test'),
				('end','org','Tomorrow','accepted','area','coding','2026-10-19T00:00:00Z',NULL,NULL,'test'),
				('other','org','Other area','accepted','other','coding','2026-10-18T12:00:00Z',NULL,NULL,'test'),
				('foreign','outside','Other org','accepted','area','coding','2026-10-18T12:00:00Z',NULL,NULL,'test');
		`);
	const window = {
		orgId: "org",
		since: "2026-10-18T00:00:00.000Z",
		until: "2026-10-19T00:00:00.000Z",
	};
	expect(
		await getTodayProjectWorkCounts(db, { ...window, projectId: "area" }),
	).toEqual({ completed: 1, landed: 2, opened: 1 });
	expect(
		await getTodayProjectWorkCounts(db, { ...window, projectId: "empty" }),
	).toEqual({ completed: 0, landed: 0, opened: 0 });
});

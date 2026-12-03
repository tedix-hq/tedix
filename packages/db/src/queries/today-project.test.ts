import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { getTodayProjectTotals } from "./today-project";

it("counts the person's project receipts without deriving attention from the interaction ledger", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const output = (
		id: string,
		org: string,
		workspace: string,
		title: string,
		updatedAt: string,
		kind = "document",
		status = "active",
		revision = 1,
		current = 1,
	) =>
		`('${id}:${revision}','${org}','${workspace}','${id}',${revision},'${id}-r${revision}',${current},'${kind}','${title}','${status}','user','person','${updatedAt}','user','person','${updatedAt}','${updatedAt}')`;
	sqlite.exec(`
	INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
	('m1','org-one','person','person','person@example.test','member','active'),
	('m2','org-one','someone-else','someone-else','else@example.test','member','active'),
	('m3','org-one','asker','asker','asker@example.test','member','active'),
	('m4','org-two','person-two','person','person@example.test','member','active'),
	('m5','org-two','asker-two','asker','asker@example.test','member','active');
	INSERT INTO work_items(id,org_id,project_id,title,created_at,admission_spec_revision) VALUES ('work','org-one','project','Work','2026-10-18','test');
	INSERT INTO os_workspaces(id,organization_id,name,visibility,status,created_by_kind,created_by_id) VALUES ('shared','org-one','Shared','org','active','user','person'),('private','org-one','Private','private','active','user','person'),('other','org-one','Other','org','active','user','person');
	INSERT INTO os_workspace_projects(organization_id,workspace_id,project_id,status,created_by_kind,created_by_id) VALUES ('org-one','shared','project','active','user','person'),('org-one','private','project','active','user','person'),('org-one','other','other-project','active','user','person');
	INSERT INTO workspace_output_index(id,organization_id,workspace_id,output_id,revision,revision_id,is_current,output_kind,title,status,output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at) VALUES
	${output("doc", "org-one", "shared", "Plan", "2026-10-18 08:00:00", "document", "active", 2)},
	${output("today", "org-one", "shared", "Today", "2026-10-18T09:00:00.000Z")},
	${output("secret", "org-one", "private", "Private", "2026-10-18T08:00:00.000Z")},
	${output("other-project-doc", "org-one", "other", "Other project", "2026-10-18T08:00:00.000Z")},
	${output("doc", "org-one", "shared", "Old plan", "2026-10-18T10:00:00.000Z", "document", "active", 1, 0)},
	${output("foreign", "org-two", "shared", "Foreign", "2026-10-18T10:00:00.000Z")},
	${output("archived", "org-one", "shared", "Archived", "2026-10-18T10:00:00.000Z", "document", "archived")},
	${output("sheet", "org-one", "shared", "Sheet", "2026-10-18T10:00:00.000Z", "sheet")};
	`);
	const insert = sqlite.prepare(
		"INSERT INTO work_interactions(id,org_id,work_item_id,project_id,target_type,target_id,status,metadata,kind,created_at,subject,prompt,creator_type,creator_id) VALUES (?,?,?,?,'user',?,'open',?,'question',?,'Question','Answer?','user','asker')",
	);
	for (const [id, org, person, metadata] of [
		["open", "org-one", "person", "{}"],
		["other-person", "org-one", "someone-else", "{}"],
		["other-org", "org-two", "person", "{}"],
		[
			"fyi",
			"org-one",
			"person",
			'{"schema":"tedix.decision-capture.v1","attention":{"kind":"fyi"}}',
		],
		["done", "org-one", "person", "{}"],
	])
		insert.run(
			id!,
			org!,
			"work",
			null,
			person!,
			metadata!,
			"2026-10-18T06:00:00.000Z",
		);
	// The answer resolves the request.
	sqlite.exec(
		"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES ('answer','org-one','done',2,'fence','user','person','Yes','answer',1,'2026-10-18T07:00:00.000Z')",
	);
	const totals = await getTodayProjectTotals(
		createDbClient(createD1Facade(sqlite)),
		{
			orgId: "org-one",
			projectId: "project",
			personId: "person",
			since: "2026-10-17T22:00:00.000Z",
			until: "2026-10-18T22:00:00.000Z",
			excludeOutputId: "today",
		},
	);
	expect(totals).toMatchObject({
		decisions: 1,
		documents: 1,
		lastTouched: "2026-10-18T08:00:00.000Z",
	});
	expect(totals).not.toHaveProperty("needsYou");
	expect(JSON.parse(totals.receiptsJson)).toEqual([
		{
			id: "doc",
			title: "Plan",
			at: "2026-10-18T08:00:00.000Z",
			source: "/outputs/doc",
		},
	]);
});

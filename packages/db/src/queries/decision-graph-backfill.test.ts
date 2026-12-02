import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { planDecisionGraphBackfillPage } from "./decision-graph-backfill";

it("pages evidence against current indexed output identities without multiplying revisions", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
	INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES
	('work','org','Work','2026-10-10T10:00:00.000Z','r1'),('target','org','Target','2026-10-10T10:00:00.000Z','r1');
	INSERT INTO workspace_output_index(id,organization_id,workspace_id,output_id,revision,revision_id,is_current,output_kind,title,status,output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at) VALUES
	('i1','org','ws','output',1,'r1',0,'doc','Output','active','user','u','2026-10-10','user','u','2026-10-10','2026-10-10'),
	('i2','org','ws','output',2,'r2',1,'doc','Output','active','user','u','2026-10-10','user','u','2026-10-10','2026-10-10'),
	('i3','other','ws','foreign',1,'r3',1,'doc','Foreign','active','user','u','2026-10-10','user','u','2026-10-10','2026-10-10');
	INSERT INTO work_evidence(id,org_id,work_item_id,uri,submitted_at,claim_key,kind,submitted_by_type,submitted_by_id) VALUES
	('a','org','work','output://output/revision','2026-10-10T10:00:00.000Z','claim','link','user','u'),
	('b','org','work','output://output','2026-10-10T10:00:00.000Z','claim','link','user','u'),
	('c','org','work','output://foreign','2026-10-10T10:00:00.000Z','claim','link','user','u'),
	('d','org','work','work://target','2026-10-10T10:00:00.000Z','claim','link','user','u'),
	('e','other','work','output://output','2026-10-10T10:00:00.000Z','claim','link','user','u');
	`);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const first = await planDecisionGraphBackfillPage(db, "org", {
		cursor: { organizationId: "org", phase: "evidence", afterId: "" },
		limit: 1,
	});
	expect(first.scanned).toBe(1);
	expect(first.edges).toMatchObject([
		{
			from: { id: "work" },
			to: { kind: "output", id: "output" },
			evidenceRef: "evidence:a",
		},
	]);
	expect(first.nextCursor).toEqual({
		organizationId: "org",
		phase: "evidence",
		afterId: "a",
	});
	const rest = await planDecisionGraphBackfillPage(db, "org", {
		cursor: first.nextCursor,
	});
	expect(rest.scanned).toBe(2);
	expect(
		rest.edges.map((edge) => [edge.evidenceRef, edge.to.kind, edge.to.id]),
	).toEqual([
		["evidence:b", "output", "output"],
		["evidence:d", "work_item", "target"],
	]);
	expect(rest.nextCursor).toBeNull();
});

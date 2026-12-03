import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getWorkspaceOutputIndexRevision } from "./read";

it("finds an output revision only in the requested organization", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insert = sqlite.prepare(`INSERT INTO workspace_output_index
		(id, organization_id, workspace_id, output_id, revision, revision_id, is_current, output_kind, title, status,
		 output_created_by_kind, output_created_by_id, output_created_at,
		 revision_created_by_kind, revision_created_by_id, revision_created_at, updated_at)
		VALUES (?, ?, 'workspace-example', ?, ?, ?, ?, 'document', 'Example', 'active',
		 'user', 'ada', '2026-11-01T00:00:00.000Z', 'user', 'ada', ?, ?)`);
	const at = "2026-11-02T00:00:00.000Z";
	insert.run(
		"output-a:7",
		"org-example",
		"output-a",
		7,
		"revision-7",
		0,
		at,
		at,
	);
	insert.run(
		"output-a:8",
		"org-example",
		"output-a",
		8,
		"revision-8",
		1,
		at,
		at,
	);
	insert.run(
		"output-b:1",
		"org-other",
		"output-b",
		1,
		"revision-foreign",
		1,
		"2026-11-03T00:00:00.000Z",
		"2026-11-03T00:00:00.000Z",
	);
	const db = createDbQueryClient(createD1Facade(sqlite));

	const found = await getWorkspaceOutputIndexRevision(db, {
		organizationId: "org-example",
		revisionId: "revision-7",
	});
	expect(found).toMatchObject({
		id: "output-a:7",
		outputId: "output-a",
		revision: 7,
	});
	// Another organization's revision id is not readable from this one.
	expect(
		await getWorkspaceOutputIndexRevision(db, {
			organizationId: "org-example",
			revisionId: "revision-foreign",
		}),
	).toBeUndefined();
});

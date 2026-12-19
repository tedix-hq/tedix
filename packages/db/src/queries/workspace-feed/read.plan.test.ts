import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getWorkspaceOutputIndexRevision } from "./read";

it("finds an output revision only in the requested organization", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-example','Example','org-example'), ('org-other','Other','org-other')",
	);
	const at = "2026-11-02T00:00:00.000Z";
	const later = "2026-11-03T00:00:00.000Z";
	await engine.query(
		`INSERT INTO workspace_output_index
		(id, organization_id, workspace_id, output_id, revision, revision_id, is_current, output_kind, title, status,
		 output_created_by_kind, output_created_by_id, output_created_at,
		 revision_created_by_kind, revision_created_by_id, revision_created_at, updated_at)
		SELECT id, org, 'workspace-example', output, revision, revision_id, is_current, 'document', 'Example', 'active',
		 'user', 'ada', '2026-11-01T00:00:00.000Z', 'user', 'ada', at, at
		FROM (VALUES
			('output-a:7', 'org-example', 'output-a', 7, 'revision-7', 0, $1),
			('output-a:8', 'org-example', 'output-a', 8, 'revision-8', 1, $1),
			('output-b:1', 'org-other', 'output-b', 1, 'revision-foreign', 1, $2)
		) AS row(id, org, output, revision, revision_id, is_current, at)`,
		[at, later],
	);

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

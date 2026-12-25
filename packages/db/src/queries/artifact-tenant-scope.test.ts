import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it } from "vite-plus/test";
import { resolveRunArtifactTenantScope } from "./artifact-scope";

it("resolves signed artifact routing from either parent and refuses conflicting owners", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		await engine.exec(`
   INSERT INTO organizations (id, name, slug) VALUES ('fictional-org', 'Example', 'example'), ('fictional-other', 'Other', 'other');
   INSERT INTO tedis (id, organization_id, name, slug) VALUES ('fictional-tedi', 'fictional-org', 'Example', 'example');
   INSERT INTO skill_entries (id, organization_id, title, content) VALUES ('fictional-skill', 'fictional-org', 'Example', '');
   INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment) VALUES
    (1, 'workflow-run', 'fictional-org', 'fictional-skill', 'fictional-tedi', 'workflow-instance', 'production');
   INSERT INTO os_gadget_executions (id, organization_id, workspace_id, gadget_id, status, granted_capabilities, policy_decision, created_by_kind, created_by_id, created_at)
    VALUES ('gadget-run', 'fictional-org', 'fictional-workspace', 'fictional-gadget', 'completed', '[]', '{}', 'user', 'fictional-user', '2026-01-01T00:00:00.000Z');
  `);
		await expect(
			resolveRunArtifactTenantScope(db, "workflow-run"),
		).resolves.toEqual({ organizationId: "fictional-org" });
		await expect(
			resolveRunArtifactTenantScope(db, "gadget-run"),
		).resolves.toEqual({
			organizationId: "fictional-org",
			workspaceId: "fictional-workspace",
		});
		await expect(
			resolveRunArtifactTenantScope(db, "missing"),
		).resolves.toBeUndefined();
		await engine.exec(
			"INSERT INTO skill_runs (skill_revision, id, organization_id, skill_id, tedi_id, workflow_instance_id, runtime_environment) VALUES (1, 'gadget-run', 'fictional-org', 'fictional-skill', 'fictional-tedi', 'gadget-instance', 'production')",
		);
		await expect(
			resolveRunArtifactTenantScope(db, "gadget-run"),
		).resolves.toEqual({
			organizationId: "fictional-org",
			workspaceId: "fictional-workspace",
		});
		await engine.exec(
			"UPDATE skill_runs SET organization_id = 'fictional-other' WHERE id = 'gadget-run'",
		);
		await expect(
			resolveRunArtifactTenantScope(db, "gadget-run"),
		).rejects.toThrow("Artifact parent scope conflict");
	} finally {
		await close();
	}
});

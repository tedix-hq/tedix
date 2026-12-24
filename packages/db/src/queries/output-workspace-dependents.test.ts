import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { listRowDependents } from "./row-dependents";

it("finds factory and installation archive blockers only in the owning organization", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('provider', 'Provider', 'provider'), ('customer', 'Customer', 'customer');
		INSERT INTO apps (id, organization_id, name, slug) VALUES ('app', 'provider', 'App', 'app');
		INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview)
		VALUES ('key', 'provider', 'Key', 'test-hash', 'preview');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
		VALUES ('ws', 'customer', 'Workspace', 'user', 'owner');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('helper', 'customer', 'Helper', 'helper');
		INSERT INTO provider_installations (
			id, provider_organization_id, provider_app_id, provider_api_key_id, external_tenant_id,
			customer_organization_id, primary_workspace_id, primary_tedi_id, allowed_origin,
			host_tenant_argument, host_tenant_namespace, provisioned_by
		) VALUES ('installation', 'provider', 'app', 'key', 'tenant', 'customer', 'ws', 'helper',
			'https://app.example', 'tenant', 'example', 'owner');
		INSERT INTO projects (id, org_id, key, name, metadata, created_at)
		VALUES ('project', 'customer', 'F', 'Project', '{"factory":{"name":"Digest","workspaceId":"ws","output":{"id":"doc"}}}', '2026-12-01');
	`);
	const workspace = { kind: "workspace" as const, id: "ws" };
	const output = { kind: "output" as const, id: "doc" };
	expect(
		await listRowDependents(db, { ...workspace, orgId: "customer" }),
	).toMatchObject([
		{ key: "installation:installation", blocksArchive: true },
		{
			key: "factory:project",
			label: 'Used by the factory "Digest"',
			blocksArchive: true,
		},
	]);
	expect(
		await listRowDependents(db, { ...output, orgId: "customer" }),
	).toMatchObject([
		{
			key: "factory:project",
			label: 'The factory "Digest" writes its summary here',
			blocksArchive: true,
		},
	]);
	for (const target of [workspace, output])
		expect(
			await listRowDependents(db, { ...target, orgId: "provider" }),
		).toEqual([]);
});

import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { listRowDependents, rowDependentsBlocking } from "./row-dependents";

it("returns an ordered preview of each tedi dependent list and keeps omitted rows blocking", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Orchard', 'orchard');
		INSERT INTO tedis (id, organization_id, name, slug, display_name)
		VALUES ('tedi', 'org', 'guide', 'guide', 'Guide');
		INSERT INTO apps (id, organization_id, name, slug) VALUES ('app', 'org', 'App', 'app');
		INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview)
		VALUES ('key', 'org', 'Test key', 'test-hash', 'preview');
	`);
	const ids = Array.from({ length: 12 }, (_, index) =>
		String(index + 1).padStart(2, "0"),
	);
	for (const id of ids.toReversed()) {
		await engine.exec(`
			INSERT INTO os_workspaces (id, organization_id, name, default_tedi_id, created_by_kind, created_by_id)
			VALUES ('${id}', 'org', 'Workspace ${id}', 'tedi', 'user', 'owner');
			INSERT INTO projects (id, org_id, key, name, lead_tedi_id, created_at)
			VALUES ('${id}', 'org', 'P${id}', 'Project ${id}', 'tedi', '2026-12-01');
			INSERT INTO provider_installations (
				id, provider_organization_id, provider_app_id, provider_api_key_id, external_tenant_id,
				customer_organization_id, primary_workspace_id, primary_tedi_id, allowed_origin,
				host_tenant_argument, host_tenant_namespace, provisioned_by
			) VALUES (
				'${id}', 'org', 'app', 'key', '${id}', 'org', '${id}', 'tedi',
				'https://embed.example', 'tenant', 'example', 'owner'
			);
			INSERT INTO skill_entries (id, organization_id, tedi_id, title, slug, content)
			VALUES ('${id}', 'org', 'tedi', 'Skill ${id}', 'skill-${id}', '');
			INSERT INTO skill_schedules (id, organization_id, skill_id, tedi_id, cron, params, next_fire_at)
			VALUES ('${id}', 'org', '${id}', 'tedi', '0 8 * * *', '{}', '2026-12-01');
		`);
	}

	const dependents = await listRowDependents(db, {
		kind: "tedi",
		id: "tedi",
		orgId: "org",
	});
	const shownKeys = [];
	for (const kind of ["workspace", "project", "installation", "schedule"]) {
		const keys = ids.slice(0, 10).map((id) => `${kind}:${id}`);
		shownKeys.push(...keys);
		expect(
			dependents.filter((row) => row.kind === kind).map((row) => row.key),
		).toEqual([...keys, `overflow:${kind}:2`]);
	}
	expect(
		rowDependentsBlocking(dependents, shownKeys).map((row) => row.label),
	).toEqual([
		"And 2 more workspaces",
		"And 2 more projects",
		"And 2 more installations",
		"And 2 more schedules",
	]);
});

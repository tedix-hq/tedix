import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createOsGadgetRevision } from "./gadget-revisions";
import { listTriggeredRuntimeApps } from "./app-triggers";
import { getOsGadget } from "./gadgets";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations(id, name, slug) VALUES ('org', 'Org', 'org');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('ws', 'org', 'Apps', 'user', 'ada', '2026-11-23', '2026-11-23');
		INSERT INTO os_gadgets
		(id, organization_id, workspace_id, name, current_revision_id, has_runtime_triggers, created_by_kind, created_by_id, created_at, updated_at)
		VALUES ('app', 'org', 'ws', 'app', 'app-r1', false, 'user', 'ada', '2026-11-23', '2026-11-23');
		INSERT INTO os_gadget_revisions
		(id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id, created_at)
		VALUES ('app-r1', 'org', 'app', 1, '{}', 'user', 'ada', '2026-11-23');`);
	return { db, engine };
}

const TRIGGERED = '{"entry":"tedix:runtime/v1","config":{"triggers":[]}}';

describe("runtime trigger candidates", () => {
	it("lists trigger apps across organizations but excludes archived apps and workspaces", async () => {
		const { db, engine } = await fixture();
		await engine.exec(`INSERT INTO organizations (id, name, slug)
			VALUES ('other', 'Other', 'other');
			INSERT INTO os_workspaces (id, organization_id, name, status, created_by_kind, created_by_id)
			VALUES ('ws-other', 'other', 'Apps', 'active', 'user', 'grace'),
				('ws-archived', 'org', 'Old apps', 'archived', 'user', 'ada');
			INSERT INTO os_gadgets
				(id, organization_id, workspace_id, name, status, current_revision_id, has_runtime_triggers, created_by_kind, created_by_id)
			SELECT id, organization_id, workspace_id, id, status, id || '-r1', true, 'user', created_by_id
			FROM (VALUES
				('trigger-a', 'org', 'ws', 'active', 'ada'),
				('trigger-b', 'other', 'ws-other', 'active', 'grace'),
				('archived-app', 'org', 'ws', 'archived', 'ada'),
				('app-in-archived-workspace', 'org', 'ws-archived', 'active', 'ada')
			) AS apps(id, organization_id, workspace_id, status, created_by_id);`);
		await engine.query(
			`INSERT INTO os_gadget_revisions
				(id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id)
			SELECT current_revision_id, organization_id, id, 1, $1, created_by_kind, created_by_id
			FROM os_gadgets WHERE has_runtime_triggers`,
			[TRIGGERED],
		);

		const rows = await listTriggeredRuntimeApps(db, { limit: 500 });
		expect(rows.map(({ gadget }) => gadget.id)).toEqual([
			"trigger-a",
			"trigger-b",
		]);
	});

	it("moves trigger membership with the current revision and leaves it intact on a stale save", async () => {
		const { db } = await fixture();
		const revision = {
			organizationId: "org",
			gadgetId: "app",
			createdByKind: "user" as const,
			createdById: "ada",
		};
		await createOsGadgetRevision(db, {
			...revision,
			id: "r2",
			expectedRevision: 1,
			manifest: TRIGGERED,
		});
		expect(await listTriggeredRuntimeApps(db, { limit: 500 })).toMatchObject([
			{ gadget: { id: "app" }, revision: { id: "r2" } },
		]);
		expect(
			await createOsGadgetRevision(db, {
				...revision,
				id: "stale",
				expectedRevision: 1,
				manifest: "{}",
			}),
		).toMatchObject({ ok: false });
		expect(await listTriggeredRuntimeApps(db, { limit: 500 })).toMatchObject([
			{ gadget: { id: "app" }, revision: { id: "r2" } },
		]);
		await createOsGadgetRevision(db, {
			...revision,
			id: "r3",
			expectedRevision: 2,
			manifest: "{}",
		});
		expect(await listTriggeredRuntimeApps(db, { limit: 500 })).toHaveLength(0);
		expect(
			await getOsGadget(db, { organizationId: "org", gadgetId: "app" }),
		).toMatchObject({ currentRevisionId: "r3" });
	});
});

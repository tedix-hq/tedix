import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { appTriggerDefinition } from "@tedix/api-contract/schemas/os-app-runtime";
import { listAutomationInventory } from "./automation-inventory";

it("counts each automation source without leaking rows, separates delivery health, and pages empty organizations", async () => {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	const now = new Date("2026-01-01T12:00:00Z");
	const before = "2026-01-01T11:00:00Z";
	const future = "2026-01-01T13:00:00Z";
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('a','Private organization','a'), ('b','Other organization','b');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('factory','a','Factory','factory');
		INSERT INTO projects (id, org_id, key, name, created_at, archived_at, metadata) VALUES
			('p','a','active','Active','${before}',NULL,'{"recurringWork":[{"enabled":true},{"enabled":false},{}]}'),
			('retired','a','retired','Retired','${before}','${before}','{"recurringWork":[{}]}');
		INSERT INTO work_due (org_id, kind, object_id, due_at) VALUES
			('a','approval-expiry','due','${before}'), ('a','orphan-run-sweep','due','${before}'), ('b','approval-expiry','other','${before}');
		INSERT INTO commitment_wake_outbox (id, org_id, kind, source_kind, source_id, due_at, next_send_at, completed_at) VALUES
			('pending','a','fixture','fixture','source','${before}','${before}',NULL),
			('complete','a','fixture','fixture','source','${before}','${before}','${before}');
		INSERT INTO mcp_event_subscriptions (id, organization_id, owner_subject, mcp_url, event_name, arguments, callback_url, sealed_credential, cursor, next_attempt_at, expires_at, created_at, updated_at) VALUES
			('live','a','user','https://mcp.example','work.created','{}','https://hooks.example','do-not-return','cursor','${before}','${future}','${before}','${before}'),
			('expired','a','user','https://mcp.example','work.created','{}','https://hooks.example','expired','cursor','${before}','${before}','${before}','${before}');
		INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url) VALUES ('site','a','site','Site','https://site.example'), ('no-bundle','a','no-bundle','No bundle','https://no-bundle.example');
		INSERT INTO tenant_bundles (id, slug, version, r2_prefix, main_module, etag, is_active, modules_json, deployed_at) VALUES ('bundle','site',1,'fixture/','index.js','fixture',true,'[]','${before}');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES ('workspace','a','Workspace','user','test');
		INSERT INTO os_gadgets (id, organization_id, workspace_id, name, current_revision_id, has_runtime_triggers, trigger_enabled, created_by_kind, created_by_id)
			VALUES ('g','a','workspace','Gadget','rev',true,'{"scheduled":{"enabled":true,"definition":"stale-definition"}}','user','test');
	`);
	const trigger = {
		id: "scheduled",
		kind: "schedule" as const,
		cron: "0 * * * *",
		method: "run",
	};
	await engine.query(
		"INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id) VALUES ('rev','a','g',1,$1,'user','test')",
		[JSON.stringify({ config: { triggers: [trigger] } })],
	);
	for (const [id, enabled, lifecycle] of [
		["healthy", true, "active"],
		["idle", true, "active"],
		["paused", false, "active"],
		["archived", false, "archived"],
	] as const) {
		await engine.query(
			"INSERT INTO skill_entries (id, organization_id, title, content, lifecycle_state) VALUES ($1,'a',$1,'fixture',$2)",
			[id, lifecycle],
		);
		await engine.query(
			"INSERT INTO skill_schedules (id, skill_id, organization_id, tedi_id, enabled, cron, next_fire_at, created_at, params) VALUES ($1,$1,'a','factory',$2,'0 * * * *',$3,$4,'{}')",
			[id, enabled, future, before],
		);
		await engine.query(
			"INSERT INTO skill_runs (skill_revision, id, workflow_instance_id, skill_id, organization_id, tedi_id, runtime_environment, status, started_at, completed_at, params) VALUES (1, $1,$1,$1,'a','factory','production','completed',$2,'2026-01-01T11:01:00Z','{}')",
			[id, before],
		);
	}
	await engine.query(
		"INSERT INTO workspace_output_index (id, organization_id, workspace_id, output_id, revision, revision_id, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, revision_created_at, skill_run_id, updated_at) VALUES ('output','a','workspace','output',1,'revision','doc','Output','ready','user','test',$1,'user','test',$1,'healthy',$1)",
		[before],
	);
	const result = await listAutomationInventory(db, { limit: 1 }, now);
	expect(result).toEqual({
		organizations: [
			{
				organizationId: "a",
				organizationName: "Private organization",
				osAppTriggers: { enabled: 0, disabled: 1, disabledSchedules: 1 },
				recurringWork: { enabled: 2, disabled: 1 },
				commitmentWakesPending: 1,
				workDueByKind: { "approval-expiry": 1, "orphan-run-sweep": 1 },
				mcpSubscriptions: 1,
				factories: {
					healthy: 1,
					idle: 1,
					paused: 1,
					archived: 1,
					failing: 0,
					not_firing: 0,
					pending: 0,
				},
				cmsTenantSites: 1,
				skillSchedules: 4,
				disabledSchedules: 2,
			},
		],
		nextCursor: "a",
	});
	const empty = await listAutomationInventory(
		db,
		{ after: "a", limit: 1 },
		now,
	);
	expect(empty.nextCursor).toBeNull();
	expect(empty.organizations[0]).toMatchObject({
		organizationId: "b",
		skillSchedules: 0,
		commitmentWakesPending: 0,
		workDueByKind: { "approval-expiry": 1 },
	});
	// A matching definition must enable the schedule; stale choices above must not.
	await engine.query(
		"UPDATE os_gadgets SET trigger_enabled = $1::jsonb WHERE id = 'g'",
		[
			JSON.stringify({
				scheduled: {
					enabled: true,
					definition: appTriggerDefinition(trigger),
				},
			}),
		],
	);
	expect(
		(await listAutomationInventory(db, { limit: 1 }, now)).organizations[0]!
			.osAppTriggers,
	).toEqual({ enabled: 1, disabled: 0, disabledSchedules: 0 });
	// One page groups several organizations: counts stay separate, and one with no rows reads zero.
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('c','Empty organization','c');
		INSERT INTO work_due (org_id, kind, object_id, due_at) VALUES ('b','approval-expiry','second','${before}');
		INSERT INTO commitment_wake_outbox (id, org_id, kind, source_kind, source_id, due_at, next_send_at) VALUES
			('b1','b','fixture','fixture','source','${before}','${before}'), ('b2','b','fixture','fixture','source','${before}','${before}');
		INSERT INTO mcp_event_subscriptions (id, organization_id, owner_subject, mcp_url, event_name, arguments, callback_url, sealed_credential, cursor, next_attempt_at, expires_at, created_at, updated_at)
			SELECT id || '-b' || n, 'b', owner_subject, mcp_url, event_name, arguments, callback_url || n, sealed_credential, cursor, next_attempt_at, expires_at, created_at, updated_at
			FROM mcp_event_subscriptions, generate_series(1, 3) AS n;
	`);
	const together = await listAutomationInventory(db, { limit: 3 }, now);
	expect(together.nextCursor).toBeNull();
	expect(
		together.organizations.map((org) => [
			org.organizationId,
			org.commitmentWakesPending,
			org.workDueByKind,
			org.mcpSubscriptions,
			org.cmsTenantSites,
		]),
	).toEqual([
		["a", 1, { "approval-expiry": 1, "orphan-run-sweep": 1 }, 1, 1],
		["b", 2, { "approval-expiry": 2 }, 3, 0],
		["c", 0, {}, 0, 0],
	]);
});

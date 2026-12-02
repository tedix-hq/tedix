import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { listFactoryScoreboard } from "./factory-scoreboard";

const ORG = "org-1";
const NOW = new Date("2026-10-14T12:00:00.000Z");

describe("listFactoryScoreboard", () => {
	it("scores loops and Blueprints through their runs, flags idle ones, in one batch", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		sqlite.exec(`
			INSERT INTO tedis(id,organization_id,name,slug,display_name) VALUES ('tedi-nova', '${ORG}', 'nova', 'nova', 'Nova'), ('tedi-miles', '${ORG}', 'miles', 'miles', '');
			INSERT INTO skill_entries(id,organization_id,title,content) VALUES
				('skill-digest', '${ORG}', 'Daily digest', ''),
				('skill-watch', '${ORG}', 'Signup watch', ''),
				('skill-gadget', '${ORG}', 'Gadget skill', ''),
				('skill-off', '${ORG}', 'Retired loop', '');
			INSERT INTO skill_schedules(id,organization_id,skill_id,tedi_id,cron,enabled,params,next_fire_at) VALUES
				('s-1', '${ORG}', 'skill-digest', 'tedi-nova', '0 7 * * *', 1, '{}', '2026-10-15'),
				('s-2', '${ORG}', 'skill-watch', 'tedi-miles', '0 * * * *', 1, '{}', '2026-10-15'),
				('s-3', '${ORG}', 'skill-off', 'tedi-miles', '0 1 * * *', 0, '{}', '2026-10-15'),
				('s-4', 'org-2', 'skill-other', 'tedi-x', '0 1 * * *', 1, '{}', '2026-10-15');
			INSERT INTO os_blueprints(id,organization_id,name,status,created_by_kind,created_by_id) VALUES
				('bp-crm', '${ORG}', 'CRM factory', 'published', 'user', 'u'),
				('bp-draft', '${ORG}', 'Draft factory', 'draft', 'user', 'u');
			INSERT INTO os_workspaces(id,organization_id,source_blueprint_id,name,created_by_kind,created_by_id) VALUES ('ws-crm', '${ORG}', 'bp-crm', 'CRM', 'user', 'u');
			INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,status,started_at,work_item_id,workflow_instance_id,runtime_environment) VALUES
				('r-1', '${ORG}', 'skill-digest', 'tedi-nova', 'completed', '2026-10-13 07:00:00', 'wi-done', 'r-1', 'production'),
				('r-2', '${ORG}', 'skill-digest', 'tedi-nova', 'failed', '2026-10-12 07:00:00', NULL, 'r-2', 'production'),
				('r-old', '${ORG}', 'skill-digest', 'tedi-nova', 'completed', '2026-10-01 07:00:00', NULL, 'r-old', 'production'),
				('r-3', '${ORG}', 'skill-watch', 'tedi-miles', 'completed', '2026-10-13 10:00:00', NULL, 'r-3', 'production'),
				('r-5', '${ORG}', 'skill-off', 'tedi-miles', 'completed', '2026-10-09 01:00:00', NULL, 'r-5', 'production'),
				('r-4', '${ORG}', 'skill-gadget', 'tedi-nova', 'completed', '2026-10-13 11:00:00', NULL, 'r-4', 'production'),
				('r-x', 'org-2', 'skill-other', 'tedi-x', 'completed', '2026-10-13 11:00:00', NULL, 'r-x', 'production');
			INSERT INTO os_gadget_executions(id,organization_id,workspace_id,run_id,created_at,gadget_id,status,granted_capabilities,policy_decision,created_by_kind,created_by_id) VALUES ('ge-1', '${ORG}', 'ws-crm', 'r-4', '2026-10-13 11:00:00', 'gadget', 'completed', '[]', '{}', 'user', 'u');
			INSERT INTO workspace_output_index(revision_id,organization_id,output_id,skill_run_id,revision_created_at,title,is_current,id,workspace_id,revision,output_kind,status,output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,updated_at) VALUES
				('rev-1', '${ORG}', 'out-1', 'r-1', '2026-10-13 07:05:00','Old brief',0,'i1','ws',1,'doc','active','user','u','2026-10-13','user','u','2026-10-13'),
				('rev-2', '${ORG}', 'out-1', 'r-1', '2026-10-13 07:06:00','Weekly brief',1,'i2','ws',2,'doc','active','user','u','2026-10-13','user','u','2026-10-13'),
				('rev-old', '${ORG}', 'out-old', 'r-old', '2026-10-01 07:05:00','Old brief',1,'i3','ws',1,'doc','active','user','u','2026-10-01','user','u','2026-10-01'),
				('rev-3', '${ORG}', 'out-2', 'r-4', '2026-10-13 11:05:00','Old lead title',0,'i4','ws',1,'doc','active','user','u','2026-10-13','user','u','2026-10-13'),
				('rev-4', '${ORG}', 'out-2', NULL, '2026-10-14 11:05:00','Lead sheet',1,'i5','ws',2,'doc','active','user','u','2026-10-13','user','u','2026-10-14'),
				('foreign', 'org-other', 'out-other', 'r-4', '2026-10-14 11:06:00','Foreign',1,'i6','ws',1,'doc','active','user','u','2026-10-14','user','u','2026-10-14');
			INSERT INTO work_items(id,org_id,title,disposition,completed_at,created_at,admission_spec_revision) VALUES ('wi-done', '${ORG}', 'Ship digest', 'completed', '2026-10-13T08:00:00.000Z', '2026-10-13T07:00:00.000Z', 'r1');
		`);
		const db = createDbClient(createD1Facade(sqlite));

		const { data, since } = await listFactoryScoreboard(db, {
			orgId: ORG,
			now: NOW,
		});

		expect(since).toBe("2026-10-07T12:00:00.000Z");
		expect(data.map((row) => [row.tediName, row.name])).toEqual([
			["miles", "Retired loop"],
			["miles", "Signup watch"],
			["Nova", "CRM factory"],
			["Nova", "Daily digest"],
		]);
		// A turned-off loop that still ran this week is paused, not idle.
		expect(data[0]).toMatchObject({
			kind: "skill_loop",
			runs: 1,
			succeeded: 1,
			paused: true,
			idle: false,
		});
		expect(data[1]).toMatchObject({
			kind: "skill_loop",
			runs: 1,
			succeeded: 1,
			outputs: 0,
			workClosed: 0,
			lastResult: null,
			paused: false,
			idle: true,
		});
		expect(data[3]).toMatchObject({
			kind: "skill_loop",
			id: "skill-digest",
			cron: "0 7 * * *",
			runs: 2,
			succeeded: 1,
			lastRunAt: "2026-10-13 07:00:00",
			outputs: 1,
			workClosed: 1,
			lastResult: {
				kind: "work_item",
				id: "wi-done",
				title: "Ship digest",
				at: "2026-10-13 08:00:00",
			},
			idle: false,
		});
		// The gadget run is the Blueprint's, so the tedi comes from the run.
		expect(data[2]).toMatchObject({
			kind: "blueprint",
			id: "bp-crm",
			tediId: "tedi-nova",
			tediName: "Nova",
			runs: 1,
			outputs: 1,
			lastResult: { kind: "output", id: "out-2", title: "Lead sheet" },
			idle: false,
		});
	});
});

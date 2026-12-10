import { expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { listFactoryScoreboard } from "./factory-scoreboard";

it("excludes another tenant's outputs even when they point to the same factory run", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		sqlite.exec(`
			INSERT INTO tedis(id,organization_id,name,slug) VALUES ('tedi','org-1','Example','example');
			INSERT INTO skill_entries(id,organization_id,title,content) VALUES ('skill','org-1','Digest','');
			INSERT INTO skill_schedules(id,organization_id,skill_id,tedi_id,cron,enabled,params,next_fire_at)
			VALUES ('schedule','org-1','skill','tedi','0 7 * * *',1,'{}','2026-10-15');
			INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,status,started_at,workflow_instance_id,runtime_environment)
			VALUES ('run','org-1','skill','tedi','completed','2026-10-13 07:00:00','run','production');
			INSERT INTO workspace_output_index(
				id,revision_id,organization_id,output_id,skill_run_id,revision_created_at,title,is_current,workspace_id,revision,output_kind,status,
				output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,updated_at
			) VALUES
				('own','own-r1','org-1','own','run','2026-10-13 07:06:00','Digest',1,'ws',1,'document','active','user','u','2026-10-13','user','u','2026-10-13'),
				('foreign','foreign-r1','org-2','foreign','run','2026-10-14 11:06:00','Foreign',1,'ws',1,'document','active','user','u','2026-10-14','user','u','2026-10-14');
		`);
		const { data } = await listFactoryScoreboard(
			createDbClient(createD1Facade(sqlite)),
			{
				orgId: "org-1",
				now: new Date("2026-10-14T12:00:00.000Z"),
			},
		);
		expect(data).toMatchObject([
			{ id: "skill", outputs: 1, lastResult: { kind: "output", id: "own" } },
		]);
	} finally {
		sqlite.close();
	}
});

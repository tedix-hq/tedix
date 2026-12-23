import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	advanceDispatcherHealthPage,
	readDispatcherHealthPage,
} from "./dispatcher-health";

it("carries an organization's alarm checkpoint across Postgres dispatcher ticks", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		const now = "2026-10-22T08:00:00.000Z";
		await engine.exec(`
			INSERT INTO organizations(id,name,slug,metadata) VALUES ('org','Org','org',
				'{"dispatcherHealth":{"alarmIntervalMinutes":30}}');
			INSERT INTO policy_packs(id,organization_id,name,slug,status,version,definition,published_at)
			VALUES ('pack','org','Pack','pack','active',1,'{"kernelRequestCoordinator":{"enabled":true}}','2026-01-01T00:00:00.000Z');
			INSERT INTO work_items(id,org_id,title,created_at,accepted_at,disposition,accountable_owner_type,accountable_owner_id,executor_id,dispatch_state,admission_spec_revision)
			VALUES ('ready','org','Ready','${now}','${now}','accepted','user','owner','codex','ready','fixture-revision');
		`);
		const scheduledTime = Date.parse(now);
		const page = await readDispatcherHealthPage(db, "test", scheduledTime);
		expect(page.cadenceChecks).toEqual([
			{
				scheduleId: "dispatcher-health:test:org",
				through: String(scheduledTime),
			},
		]);
		await advanceDispatcherHealthPage(db, page);
		expect(
			(await readDispatcherHealthPage(db, "test", scheduledTime + 120_000))
				.rows,
		).toEqual([]);
		expect(
			(await readDispatcherHealthPage(db, "test", scheduledTime + 1_800_000))
				.rows,
		).toMatchObject([{ orgId: "org" }]);
	} finally {
		await close();
	}
}, 30_000);

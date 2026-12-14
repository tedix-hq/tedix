import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../../client";
import { createPGliteFacade } from "../../test/pglite-facade";
import { sweepObsoleteWorkInteractions } from "@tedix/db/queries/work-items/interaction-expiry";

const now = "2026-11-28T12:00:00.000Z";

// The expiry sweep's concurrent-update fence compares the stored jsonb
// metadata; the recorded production failure was `operator does not exist:
// json = json` from the SQLite-shaped predicate.
describe("obsolete interaction expiry on postgres", () => {
	let db: DbClient;
	let engine: PGlite;
	let close: () => unknown;
	beforeAll(async () => {
		const fixture = await createPGliteFacade();
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
		// Table shapes only: no writer triggers or foreign keys.
		await fixture.engine.exec("SET session_replication_role = replica");
		db = fixture.db;
		engine = fixture.engine;
		close = fixture.close;
		await fixture.engine.exec(`
			INSERT INTO organizations(id,name,slug,metadata)
			VALUES ('org','Org','org','{}');
			INSERT INTO work_interactions(id,org_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,expires_at,created_at,metadata)
			VALUES ('stale','org','question','open','Pick a lunch date','Choose Friday or Monday','system','tedix','user','person','2026-11-01T00:00:00.000Z','2026-10-01T00:00:00.000Z','{}'),
				('fresh','org','question','open','Pick a lunch date','Choose Friday or Monday','system','tedix','user','person',NULL,'2026-11-27T00:00:00.000Z','{}');
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ('handoff','org','work','handoff','open','Review a Work blocker','Review routing','system','tedix','tedi','delegate','2026-11-01T00:00:00.000Z','{"source":"work-run-block"}');
		`);
	});
	afterAll(() => close());

	it("expires the obsolete request through the jsonb metadata fence", async () => {
		const result = await sweepObsoleteWorkInteractions(db, {
			now,
			limit: 100,
			dryRun: false,
		});
		expect(result).toMatchObject({ observed: 2, candidates: 2, expired: 2 });
		const status = async (id: string) =>
			(
				await engine.query<{ status: string }>(
					`SELECT status FROM work_interactions WHERE id = $1`,
					[id],
				)
			).rows[0]?.status;
		expect(await status("stale")).toBe("expired");
		expect(await status("fresh")).toBe("open");
		expect(await status("handoff")).toBe("expired");
		expect(
			(
				await engine.query(
					"SELECT metadata FROM work_item_comments WHERE work_item_id='work'",
				)
			).rows,
		).toEqual([
			{
				metadata: expect.objectContaining({
					cause: "handoff_idle",
					requestId: "handoff",
				}),
			},
		]);
	});
});

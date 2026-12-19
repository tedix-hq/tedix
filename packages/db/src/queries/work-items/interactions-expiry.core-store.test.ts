import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { sweepObsoleteWorkInteractions } from "@tedix/db/queries/work-items/interaction-expiry";

const now = "2026-11-28T12:00:00.000Z";

// The expiry sweep's concurrent-update fence compares the stored jsonb
// metadata; the recorded production failure was `operator does not exist:
// json = json` from the SQLite-shaped predicate.
describe("obsolete interaction expiry on postgres", () => {
	it("expires the obsolete request through the jsonb metadata fence", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(`
			INSERT INTO organizations(id,name,slug,metadata)
			VALUES ('org','Org','org','{}');
			INSERT INTO users (id,email) VALUES ('person','person@example.test');
			INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,status)
			VALUES ('membership','org','person','person','person@example.test','active');
			INSERT INTO tedis (id,organization_id,name,slug,status)
			VALUES ('delegate','org','Delegate','delegate','active');
			INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision)
			VALUES ('work','org','Work','2026-10-01T00:00:00.000Z','spec');
			INSERT INTO work_interactions(id,org_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,expires_at,created_at,metadata)
			VALUES ('stale','org','question','open','Pick a lunch date','Choose Friday or Monday','system','tedix','user','person','2026-11-01T00:00:00.000Z','2026-10-01T00:00:00.000Z','{}'),
				('fresh','org','question','open','Pick a lunch date','Choose Friday or Monday','system','tedix','user','person',NULL,'2026-11-27T00:00:00.000Z','{}');
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ('handoff','org','work','handoff','open','Review a Work blocker','Review routing','system','tedix','tedi','delegate','2026-11-01T00:00:00.000Z','{"source":"work-run-block"}');
		`);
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

import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { sweepObsoleteWorkInteractions } from "@tedix/db/queries/work-items/interaction-expiry";

import { respondToWorkInteraction } from "./interaction-responses";
import { getWorkRunBlockWait } from "./run-block-waits";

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
			INSERT INTO organization_members (id,organization_id,user_id,email,status)
			VALUES ('membership','org','person','person@example.test','active');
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

	it("asks again once for current and historical holds, then closes only the unanswered retry, never a Check", async () => {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(`
			INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org');
			INSERT INTO users (id,email) VALUES ('person','person@example.test');
			INSERT INTO organization_members (id,organization_id,user_id,email,status)
			VALUES ('member','org','person','person@example.test','active');
			INSERT INTO tedis (id,organization_id,name,slug,status)
			VALUES ('delegate','org','Delegate','delegate','active');
			INSERT INTO work_items (id,org_id,title,accountable_owner_type,accountable_owner_id,disposition,version,created_at,admission_spec_revision, metadata)
			SELECT id, 'org', id, owner_type, owner_id, 'accepted', version, '2026-10-01T00:00:00.000Z', 'spec',
				jsonb_build_object('runBlock', jsonb_build_object('interactionId', id || '-ask', 'version', 1,
					'kind', block_kind, 'detail', 'Waiting for help', 'question', prompt, 'handoff', prompt))
			FROM (VALUES
				('live','user','person',1,'person','Can you approve this purchase?'),
				('historical','tedi','delegate',1,'capability','Please find an executor with access.'),
				('edited','user','person',2,'person','Please confirm the expected result.')
			) AS fixture(id, owner_type, owner_id, version, block_kind, prompt);
			INSERT INTO work_items (id,org_id,title,accountable_owner_type,accountable_owner_id,disposition,version,created_at,admission_spec_revision, metadata)
			SELECT 'zcheck', org_id, 'zcheck', accountable_owner_type, accountable_owner_id, 'accepted', 1, created_at, 'spec',
				jsonb_set(metadata || '{"reviewStep":"check"}', '{runBlock,interactionId}', '"zcheck-ask"')
			FROM work_items WHERE id = 'live';
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,expires_at,created_at,metadata)
			VALUES
				('live-ask','org','live','question','open','Answer needed','Can you approve this purchase?','system','tedix','user','person',
					'2026-11-27T00:00:00.000Z','2026-11-01T00:00:00.000Z','{"source":"work-run-block","triage":{"disposition":"owner"}}'),
				('historical-ask','org','historical','handoff','open','Review a Work blocker','Please find an executor with access.','system','tedix','tedi','delegate',
					NULL,'2026-11-01T00:00:00.000Z','{"source":"work-run-block"}'),
				('zcheck-ask','org','zcheck','question','open','Answer needed','Can you approve this purchase?','system','tedix','user','person',
					'2026-11-27T00:00:00.000Z','2026-11-01T00:00:00.000Z','{"source":"work-run-block"}'),
				('edited-ask','org','edited','question','open','Answer needed','Please confirm the expected result.','system','tedix','user','person',
					NULL,'2026-11-01T00:00:00.000Z','{"source":"work-run-block"}');
			UPDATE work_interactions SET status='expired', expired_at='2026-11-10T00:00:00.000Z',
				version=2, resolution_fence='prior-sweep' WHERE id IN ('historical-ask','edited-ask');
		`);
		const sweep = (at: string) =>
			sweepObsoleteWorkInteractions(db, { now: at, limit: 100, dryRun: false });
		await sweep(now);
		const retries = async () =>
			(
				await engine.query<{
					id: string;
					work_item_id: string;
					target_type: string;
					target_id: string;
					prompt: string;
				}>(
					`SELECT id, work_item_id, target_type, target_id, prompt FROM work_interactions WHERE status = 'open' ORDER BY work_item_id`,
				)
			).rows;
		const [agent, human, check] = await retries();
		expect(await retries()).toEqual([
			expect.objectContaining({
				work_item_id: "historical",
				target_type: "tedi",
				target_id: "delegate",
				prompt: expect.stringContaining("Please find an executor with access."),
			}),
			expect.objectContaining({
				work_item_id: "live",
				target_type: "user",
				target_id: "person",
				prompt: expect.stringContaining("the Work will close as outdated"),
			}),
			expect.objectContaining({
				work_item_id: "zcheck",
				prompt: expect.stringContaining("This Check waits"),
			}),
		]);
		expect(
			(
				await engine.query(
					"SELECT metadata->'runBlock' AS block FROM work_items WHERE id='historical'",
				)
			).rows,
		).toEqual([
			{
				block: expect.objectContaining({
					interactionId: agent!.id,
					expiryRetryOf: "historical-ask",
				}),
			},
		]);
		await sweep("2026-11-29T12:00:00.000Z");
		expect(await retries()).toEqual([agent, human, check]);
		await respondToWorkInteraction(db, {
			id: "reply",
			orgId: "org",
			interactionId: agent!.id,
			expectedVersion: 1,
			responder: { type: "tedi", id: "delegate" },
			responseKind: "handoff_accepted",
			resolvesRequest: true,
			body: "The test executor has access now.",
			now: "2026-11-29T12:01:00.000Z",
		});
		expect(
			await getWorkRunBlockWait(
				db,
				"org",
				"historical",
				"2026-11-29T12:01:00.000Z",
			),
		).toBeNull();

		await sweep("2026-12-06T12:00:00.000Z");
		await sweep("2026-12-07T12:00:00.000Z");
		expect(await retries()).toEqual([]);
		expect(
			(await engine.query("SELECT id, disposition FROM work_items ORDER BY id"))
				.rows,
		).toEqual([
			{ id: "edited", disposition: "accepted" },
			{ id: "historical", disposition: "accepted" },
			{ id: "live", disposition: "cancelled" },
			{ id: "zcheck", disposition: "accepted" },
		]);
		// Without a request, the daily retry asks again.
		expect(
			(
				await engine.query(
					"SELECT metadata->'runBlock'->>'interactionId' AS request FROM work_items WHERE id='zcheck'",
				)
			).rows,
		).toEqual([{ request: null }]);
		expect(
			(
				await engine.query(
					"SELECT payload->>'reason' AS reason FROM work_events WHERE work_item_id='live' AND event_type='work.cancelled'",
				)
			).rows,
		).toEqual([
			{ reason: expect.stringContaining("after it was asked twice") },
		]);
	});
});

import { expect, it, onTestFinished } from "vite-plus/test";
import { sweepSupersededSupportDraftInteractions } from "@tedix/db/queries/work-items/interaction-support-drafts";
import { createMigratedPostgres } from "../../test/test-postgres";

async function fixture(
	latest: { targetId?: string; source?: string; version?: number } = {},
) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations(id,name,slug) VALUES('orchard','Orchard','orchard');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('support','orchard','SUP','Support','2026-10-01T00:00:00Z');
		INSERT INTO users(id,email) VALUES ('author','author@example.test'), ('river','river@example.test'), ('other-person','other@example.test');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status) VALUES
			('m-author','orchard','author','author','author@example.test','member','active'),
			('m-river','orchard','river','river','river@example.test','member','active'),
			('m-other','orchard','other-person','other-person','other@example.test','member','active');`);
	for (const [id, version, source] of [
		["older", 2, "support-draft"],
		["adapter", 2, "night-source-adapter"],
		["latest", 3, "support-draft"],
	] as const) {
		const metadata = {
			source: id === "latest" ? (latest.source ?? source) : source,
			supportTicketId: "ticket",
			supportVersion: id === "latest" ? (latest.version ?? version) : version,
			...(source === "night-source-adapter"
				? {
						originalSource: "support-work-draft",
						sourceKey: `support-draft:ticket:${version}`,
						decisionDeck: { classId: "support.reply", kind: "outbound" },
					}
				: {}),
		};
		await engine.query(
			"INSERT INTO work_interactions(id,org_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,status,metadata) VALUES($1,'orchard','support','question','Draft','Retained reply','user','author','user',$2,'2026-10-19T00:00:00Z','open',$3)",
			[id, id === "latest" ? (latest.targetId ?? "river") : "river", metadata],
		);
	}
	return { db, engine };
}

it("supersedes both producer forms under the deployed guards without answering or changing source content", async () => {
	const { db, engine } = await fixture();
	expect(
		await sweepSupersededSupportDraftInteractions(db, {
			orgId: "orchard",
			targetId: "river",
			now: "2026-10-20T08:00:00.000Z",
			limit: 50,
		}),
	).toEqual({ superseded: 2, scanned: 2, hasMore: false });
	for (const id of ["older", "adapter"]) {
		expect(
			(
				await engine.query(
					"SELECT status,prompt,version,metadata #>> '{supersession,supersededBy}' AS successor FROM work_interactions WHERE id=$1",
					[id],
				)
			).rows,
		).toEqual([
			{
				status: "expired",
				prompt: "Retained reply",
				version: 2,
				successor: "latest",
			},
		]);
	}
	expect(
		(
			await engine.query(
				"SELECT status FROM work_interactions WHERE id='latest'",
			)
		).rows,
	).toEqual([{ status: "open" }]);
	expect(
		(await engine.query("SELECT id FROM work_interaction_responses")).rows,
	).toEqual([]);
});

it.each([
	["prompt", "prompt='Changed reply',"],
	["recipient", "target_id='other-person',"],
	["resolution", "resolved_at='2026-10-20T08:00:00.000Z',"],
	["cancellation", "cancelled_at='2026-10-20T08:00:00.000Z',"],
])("rejects %s changes disguised as supersession", async (_name, extra) => {
	const { engine } = await fixture();
	await expect(
		engine.query(
			`UPDATE work_interactions SET ${extra} status='expired',version=version+1,resolution_fence='new-fence',expired_at='2026-10-20T08:00:00.000Z',metadata=jsonb_set(metadata,'{supersession}',$1) WHERE id='older'`,
			[
				{
					reason: "newer_support_draft",
					supersededBy: "latest",
					at: "2026-10-20T08:00:00.000Z",
				},
			],
		),
	).rejects.toMatchObject({ code: "23514" });
});

it.each([
	"missing",
	"wrong-person",
	"wrong-version",
	"wrong-source",
	"wrong-time",
])("rejects an invalid successor or timestamp: %s", async (variant) => {
	const { engine } = await fixture({
		...(variant === "wrong-person" ? { targetId: "other-person" } : {}),
		...(variant === "wrong-version" ? { version: 2 } : {}),
		...(variant === "wrong-source" ? { source: "manual" } : {}),
	});
	const successor = variant === "missing" ? "missing" : "latest";
	await expect(
		engine.query(
			"UPDATE work_interactions SET status='expired',version=version+1,resolution_fence='new-fence',expired_at='2026-10-20T08:00:00.000Z',metadata=jsonb_set(metadata,'{supersession}',$1) WHERE id='older'",
			[
				{
					reason: "newer_support_draft",
					supersededBy: successor,
					at:
						variant === "wrong-time"
							? "2026-10-21T08:00:00.000Z"
							: "2026-10-20T08:00:00.000Z",
				},
			],
		),
	).rejects.toMatchObject({ code: "23514" });
});

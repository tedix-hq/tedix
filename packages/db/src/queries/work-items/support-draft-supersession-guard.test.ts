import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { sweepSupersededSupportDraftInteractions } from "@tedix/db/queries/work-items/interaction-support-drafts";

function fixture(
	latest: { targetId?: string; source?: string; version?: number } = {},
) {
	const sqlite = createMigratedSqlite();
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('orchard','Orchard','orchard');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('support','orchard','SUP','Support','2026-10-01T00:00:00Z');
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
		sqlite
			.prepare(
				"INSERT INTO work_interactions(id,org_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,status,metadata) VALUES(?,'orchard','support','question','Draft','Retained reply','user','author','user',?,'2026-10-19T00:00:00Z','open',?)",
			)
			.run(
				id,
				id === "latest" ? (latest.targetId ?? "river") : "river",
				JSON.stringify(metadata),
			);
	}
	return sqlite;
}

it("supersedes both producer forms under the deployed guards without answering or changing source content", async () => {
	const sqlite = fixture();
	const db = createDbQueryClient(createD1Facade(sqlite));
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
			sqlite
				.prepare(
					"SELECT status,prompt,version,json_extract(metadata,'$.supersession.supersededBy') AS successor FROM work_interactions WHERE id=?",
				)
				.get(id),
		).toEqual({
			status: "expired",
			prompt: "Retained reply",
			version: 2,
			successor: "latest",
		});
	}
	expect(
		sqlite
			.prepare("SELECT status FROM work_interactions WHERE id='latest'")
			.get(),
	).toEqual({ status: "open" });
	expect(
		sqlite
			.prepare("SELECT count(*) AS count FROM work_interaction_responses")
			.get(),
	).toEqual({ count: 0 });
});

it.each([
	["prompt", "prompt='Changed reply',"],
	["recipient", "target_id='other-person',"],
	["resolution", "resolved_at='2026-10-20T08:00:00.000Z',"],
	["cancellation", "cancelled_at='2026-10-20T08:00:00.000Z',"],
])("rejects %s changes disguised as supersession", (_name, extra) => {
	const sqlite = fixture();
	expect(() =>
		sqlite
			.prepare(
				`UPDATE work_interactions SET ${extra} status='expired',version=version+1,resolution_fence='new-fence',expired_at='2026-10-20T08:00:00.000Z',metadata=json_set(metadata,'$.supersession',json(?)) WHERE id='older'`,
			)
			.run(
				JSON.stringify({
					reason: "newer_support_draft",
					supersededBy: "latest",
					at: "2026-10-20T08:00:00.000Z",
				}),
			),
	).toThrow();
});

it.each([
	"missing",
	"wrong-person",
	"wrong-version",
	"wrong-source",
	"wrong-time",
])("rejects an invalid successor or timestamp: %s", (variant) => {
	const sqlite = fixture({
		...(variant === "wrong-person" ? { targetId: "other-person" } : {}),
		...(variant === "wrong-version" ? { version: 2 } : {}),
		...(variant === "wrong-source" ? { source: "manual" } : {}),
	});
	const successor = variant === "missing" ? "missing" : "latest";
	expect(() =>
		sqlite
			.prepare(
				"UPDATE work_interactions SET status='expired',version=version+1,resolution_fence='new-fence',expired_at='2026-10-20T08:00:00.000Z',metadata=json_set(metadata,'$.supersession',json(?)) WHERE id='older'",
			)
			.run(
				JSON.stringify({
					reason: "newer_support_draft",
					supersededBy: successor,
					at:
						variant === "wrong-time"
							? "2026-10-21T08:00:00.000Z"
							: "2026-10-20T08:00:00.000Z",
				}),
			),
	).toThrow();
});

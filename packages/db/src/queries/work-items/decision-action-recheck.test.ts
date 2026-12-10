import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { decisionActionChangeDetail } from "./decision-action-recheck";

const orgId = "org";
const workId = "00000000-0000-4000-8000-000000000001";
const createdAt = "2026-10-20T10:00:00.000Z";
const later = "2026-10-21T10:00:00.000Z";

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,'Database copy',?,'test')",
		)
		.run(workId, orgId, createdAt);
	sqlite
		.prepare(
			"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES ('member',?,'person-subject','person','person@example.test','member','active')",
		)
		.run(orgId);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const request = {
		creatorType: "external_agent",
		creatorId: "asking-agent",
		id: "card",
		workItemId: workId,
		createdAt,
		status: "resolved",
		kind: "question",
		targetType: "user",
		targetId: "person",
		subject: "Delete the paused database copy?",
		prompt: "Delete before it resumes?",
		metadata: {
			decisionSources: [
				{ kind: "work", id: workId, version: 1, commentCount: 0 },
			],
		},
	};
	return {
		sqlite,
		request,
		check: async () =>
			(await decisionActionChangeDetail(db, orgId, request))?.text ?? null,
		detail: (reviewedThrough?: string) =>
			decisionActionChangeDetail(
				db,
				orgId,
				{ ...request, status: "open" },
				{ reviewedThrough },
			),
	};
}

it("allows a current delete approval at continuation time", async () => {
	const { check } = fixture();
	expect(await check()).toBeNull();
});

it.each(["external_agent", "tedi"])(
	"ignores the asking %s's declared progress at answer and continuation time",
	async (creatorType) => {
		const { sqlite, request, check, detail } = fixture();
		request.creatorType = creatorType;
		sqlite
			.prepare(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ('progress',?,?,?,?,?,?,?)",
			)
			.run(
				orgId,
				workId,
				creatorType,
				request.creatorId,
				"Still working; waiting for your answer.",
				JSON.stringify({ decisionImpact: "progress" }),
				later,
			);
		expect(await detail()).toBeNull();
		expect(await check()).toBeNull();
		// A fact from the same agent must not be hidden by later progress.
		sqlite
			.prepare(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES ('fact',?,?,?,?,?,?)",
			)
			.run(
				orgId,
				workId,
				creatorType,
				request.creatorId,
				"Credits granted; this is production.",
				"2026-10-20T12:00:00.000Z",
			);
		expect((await detail())?.note).toContain("this is production");
		expect(await check()).toContain("this is production");
		expect(await detail("2026-10-20T12:00:00.000Z")).toBeNull();
	},
);

it.each([
	["external_agent", "other-agent", { decisionImpact: "progress" }],
	["tedi", "asking-agent", { decisionImpact: "progress" }],
	["external_agent", null, { decisionImpact: "progress" }],
	["external_agent", "asking-agent", {}],
	["external_agent", "asking-agent", { decisionImpact: "facts" }],
])(
	"keeps comments from %s/%s with %j blocking",
	async (authorType, authorId, metadata) => {
		const { sqlite, check, detail } = fixture();
		sqlite
			.prepare(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ('comment',?,?,?,?,?,?,?)",
			)
			.run(
				orgId,
				workId,
				authorType,
				authorId,
				"Check the current facts.",
				JSON.stringify(metadata),
				later,
			);
		expect(await detail()).not.toBeNull();
		expect(await check()).toContain("Check the current facts.");
	},
);

it.each(["completed", "cancelled"])(
	"blocks a delete approval after Work is %s",
	async (disposition) => {
		const { sqlite, check } = fixture();
		sqlite
			.prepare("UPDATE work_items SET disposition=? WHERE id=?")
			.run(disposition, workId);
		expect(await check()).toContain(disposition);
	},
);

it("blocks a delete approval after a new credit comment", async () => {
	const { sqlite, check } = fixture();
	sqlite
		.prepare(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('credit',?,?,'user','Credits granted; this is production.',?)",
		)
		.run(orgId, workId, later);
	expect(await check()).toContain("Credits granted; this is production.");
});

it("lets the person answer against a newer comment they have read, and no newer", async () => {
	const { sqlite, detail } = fixture();
	const comment = (id: string, at: string) =>
		sqlite
			.prepare(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES (?,?,?,'tedi','Checks are green.',?)",
			)
			.run(id, orgId, workId, at);
	comment("progress", later);
	expect(await detail()).toEqual({
		text: "The linked Work has a newer comment: Checks are green.",
		reviewableThrough: later,
		note: "Checks are green.",
	});
	expect(await detail(later)).toBeNull();
	comment("after", "2026-10-22T10:00:00.000Z");
	expect((await detail(later))?.reviewableThrough).toBe(
		"2026-10-22T10:00:00.000Z",
	);
});

it("keeps honouring the reviewed version stored on a resolving answer", async () => {
	const { sqlite, check } = fixture();
	sqlite
		.prepare(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('progress',?,?,'tedi','Checks are green.',?)",
		)
		.run(orgId, workId, later);
	expect(await check()).toContain("Checks are green.");
	sqlite
		.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES ('card',?,?,'question','Delete the paused database copy?','Delete before it resumes?','system','tedix','user','person',?)",
		)
		.run(orgId, workId, createdAt);
	sqlite
		.prepare(
			"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES ('answer',?,'card',2,'fence','user','person','Yes','answer',1,?,?)",
		)
		.run(orgId, JSON.stringify({ reviewedChangesThrough: later }), later);
	expect(await check()).toBeNull();
});

it("blocks superseded Work without relying on a version bump", async () => {
	const { sqlite, check } = fixture();
	sqlite
		.prepare(
			"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES ('replacement',?,'new-work',?,'supersedes',?)",
		)
		.run(orgId, workId, later);
	expect(await check()).toContain("superseded");
});

it("blocks a newer card for the same subject, with a tenant fence", async () => {
	const { sqlite, check } = fixture();
	sqlite.exec(
		"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES ('foreign-member','other-org','person-subject','person','person@example.test','member','active')",
	);
	const insert = sqlite.prepare(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES (?, ?, ?, 'question', 'Keep the production database?', 'Credits renewed', 'system', 'tedix', 'user', 'person', ?)",
	);
	insert.run("foreign", "other-org", workId, later);
	expect(await check()).toBeNull();
	insert.run("newer", orgId, workId, later);
	expect(await check()).toContain("newer");
});

import { readFileSync } from "node:fs";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { and, eq } from "drizzle-orm";
import { workItems } from "../../schema-pg/tables/work";
import { decisionActionChangeDetail } from "./decision-action-recheck";
import { buildBlockInteraction } from "./run-block-statements";

const orgId = "org";
const workId = "00000000-0000-4000-8000-000000000001";
const createdAt = "2026-10-20T10:00:00.000Z";
const later = "2026-10-21T10:00:00.000Z";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org'), ('other-org','Other','other-org');
		INSERT INTO users (id,email) VALUES ('person','person@example.test');`);
	await engine.query(
		"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,'Database copy',$3,'test')",
		[workId, orgId, createdAt],
	);
	await engine.query(
		"INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES ('member',$1,'person','person@example.test','member','active')",
		[orgId],
	);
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
		db,
		engine,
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

it.each(["external_agent", "tedi"])(
	"ignores the asking %s's declared progress at answer and continuation time",
	async (creatorType) => {
		const { engine, request, check, detail } = await fixture();
		request.creatorType = creatorType;
		await engine.query(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ('progress',$1,$2,$3,$4,$5,$6,$7)",
			[
				orgId,
				workId,
				creatorType,
				request.creatorId,
				"Still working; waiting for your answer.",
				{ decisionImpact: "progress" },
				later,
			],
		);
		expect(await detail()).toBeNull();
		expect(await check()).toBeNull();
		// A fact from the same agent must not be hidden by later progress.
		await engine.query(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES ('fact',$1,$2,$3,$4,$5,$6)",
			[
				orgId,
				workId,
				creatorType,
				request.creatorId,
				"Credits granted; this is production.",
				"2026-10-20T12:00:00.000Z",
			],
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
	["external_agent", "asking-agent", { decisionImpact: "facts" }],
])(
	"keeps comments from %s/%s with %j blocking",
	async (authorType, authorId, metadata) => {
		const { engine, check, detail } = await fixture();
		await engine.query(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ('comment',$1,$2,$3,$4,$5,$6,$7)",
			[
				orgId,
				workId,
				authorType,
				authorId,
				"Check the current facts.",
				metadata,
				later,
			],
		);
		expect(await detail()).not.toBeNull();
		expect(await check()).toContain("Check the current facts.");
	},
);

it("lets an agent's status note under a person's login pass until the question is answered", async () => {
	const { engine, request, detail, check } = await fixture();
	const noted = (id: string, metadata: object, at: string) =>
		engine.query(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ($1,$2,$3,'user','person',$1,$4,$5)",
			[id, orgId, workId, metadata, at],
		);
	const agent = {
		agentSession: "claude-code:session",
		agentHarness: "claude-code",
	};
	await noted("status", agent, later);
	await noted("runner", { source: "tedix-dispatcher" }, later);
	expect(await detail()).toBeNull();
	// The person's own words and a declared change still stop the answer.
	const typed = "2026-10-21T11:00:00.000Z";
	await noted(
		"typed at a terminal",
		{ agentSession: "cli:sh1", agentHarness: "cli" },
		typed,
	);
	expect((await detail())?.note).toBe("typed at a terminal");
	const changed = "2026-10-21T12:00:00.000Z";
	await noted(
		"changes the question",
		{ ...agent, decisionImpact: "facts" },
		changed,
	);
	expect((await detail(typed))?.note).toBe("changes the question");
	expect(await detail(changed)).toBeNull();
	// After the answer, the same kind of note may correct it: hold the action.
	Object.assign(request, { resolvedAt: "2026-10-21T13:00:00.000Z" });
	await engine.query(
		"DELETE FROM work_item_comments WHERE id IN ('typed at a terminal','changes the question')",
	);
	expect(await check()).toBeNull();
	await noted("correction", agent, "2026-10-21T14:00:00.000Z");
	expect(await check()).toContain("correction");
});

it.each(["completed", "cancelled"])(
	"blocks a delete approval after Work is %s",
	async (disposition) => {
		const { engine, check } = await fixture();
		await engine.query("UPDATE work_items SET disposition=$1 WHERE id=$2", [
			disposition,
			workId,
		]);
		expect(await check()).toContain(disposition);
	},
);

it("lets the person answer against a newer comment they have read, and no newer", async () => {
	const { engine, detail } = await fixture();
	const comment = (id: string, at: string) =>
		engine.query(
			"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ($1,$2,$3,'tedi','Checks are green.',$4)",
			[id, orgId, workId, at],
		);
	await comment("progress", later);
	expect(await detail()).toMatchObject({
		reviewableThrough: later,
		note: "Checks are green.",
	});
	expect(await detail(later)).toBeNull();
	await comment("after", "2026-10-22T10:00:00.000Z");
	expect((await detail(later))?.reviewableThrough).toBe(
		"2026-10-22T10:00:00.000Z",
	);
});

it("keeps honouring the reviewed version stored on a resolving answer", async () => {
	const { engine, check } = await fixture();
	await engine.query(
		"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,body,created_at) VALUES ('credit',$1,$2,'user','Credits granted; this is production.',$3)",
		[orgId, workId, later],
	);
	expect(await check()).toContain("Credits granted; this is production.");
	await engine.query(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES ('card',$1,$2,'question','Delete the paused database copy?','Delete before it resumes?','system','tedix','user','person',$3)",
		[orgId, workId, createdAt],
	);
	await engine.query(
		"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES ('answer',$1,'card',2,'fence','user','person','Yes','answer',true,$2,$3)",
		[orgId, { reviewedChangesThrough: later }, later],
	);
	expect(await check()).toBeNull();
});

it("blocks superseded Work without relying on a version bump", async () => {
	const { engine, check } = await fixture();
	await engine.query(
		"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ('new-work',$1,'Replacement',$2,'test')",
		[orgId, later],
	);
	await engine.query(
		"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at) VALUES ('replacement',$1,'new-work',$2,'supersedes',$3)",
		[orgId, workId, later],
	);
	expect(await check()).toContain("superseded");
});

it("blocks a newer card for the same subject, with a tenant fence", async () => {
	const { engine, request, check } = await fixture();
	await engine.exec(`
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status)
		VALUES ('foreign-member','other-org','person','person@example.test','member','active');
		INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision)
		VALUES ('foreign-work','other-org','Foreign copy','${createdAt}','test');
	`);
	const insert = (id: string, org: string, item: string, subject: string) =>
		engine.query(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES ($1,$2,$3,'question',$4,'Credits renewed','system','tedix','user','person',$5)",
			[id, org, item, subject, later],
		);
	await insert(
		"foreign",
		"other-org",
		"foreign-work",
		"Delete the paused database copy?",
	);
	expect(await check()).toBeNull();
	await insert("newer", orgId, workId, "Keep the production database?");
	expect(await check()).toContain("newer");
	// A person may ask the same manager two things about one task.
	request.creatorType = "user";
	expect(await check()).toBeNull();
	await insert("again", orgId, workId, request.subject);
	expect(await check()).toContain("again");
	request.creatorType = "external_agent";
	// A closed card asks nothing, so it cannot hold the older one.
	await engine.exec(
		"UPDATE work_interactions SET status='cancelled',cancelled_at=created_at,resolution_fence='closed',version=2 WHERE id IN ('newer','again')",
	);
	expect(await check()).toBeNull();
});

it("keeps one open run blocker per Work and leaves asked questions answerable", async () => {
	const { db, engine, request, check } = await fixture();
	const raise = (id: string, at: string) =>
		db.batch([
			...buildBlockInteraction(db, {
				orgId,
				id,
				target: { type: "user", id: "person" },
				prompt: `Blocked: ${id}`,
				at,
				kind: "handoff",
				expiresAt: null,
				fence: and(eq(workItems.orgId, orgId), eq(workItems.id, workId)),
			}),
		]);
	await engine.query(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES ('card',$1,$2,'question','Delete the paused database copy?','Delete before it resumes?','user','person','user','person',$3)",
		[orgId, workId, createdAt],
	);
	await raise("first", later);
	await raise("second", "2026-10-22T10:00:00.000Z");
	const rows = await engine.query(
		"SELECT i.id,i.status,a.metadata->>'replacedById' AS replaced FROM work_interactions i LEFT JOIN audit_events a ON a.resource_id=i.id AND a.action='decision.superseded' ORDER BY i.id",
	);
	expect(rows.rows).toEqual([
		{ id: "card", status: "open", replaced: null },
		{ id: "first", status: "cancelled", replaced: "second" },
		{ id: "second", status: "open", replaced: null },
	]);
	request.status = "open";
	expect(await check()).toBeNull();
	// The one-time clean-up reaches the same state for cards already open.
	await engine.query(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES ('stale',$1,$2,'handoff','Review a Work blocker','Old','system','tedix','user','person',$3,$4)",
		[orgId, workId, createdAt, { source: "work-run-block" }],
	);
	await engine.exec(
		readFileSync(
			new URL(
				"../../../drizzle-pg/20261225213849_retire_replaced_run_blockers/migration.sql",
				import.meta.url,
			),
			"utf8",
		),
	);
	const stale = await engine.query(
		"SELECT i.status,a.metadata->>'replacedById' AS replaced FROM work_interactions i JOIN audit_delivery_outbox a ON a.resource_id=i.id WHERE i.id='stale'",
	);
	expect(stale.rows).toEqual([{ status: "cancelled", replaced: "second" }]);
});

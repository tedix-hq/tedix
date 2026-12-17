import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	listUndeliveredWorkInteractionResponses,
	listWorkInteractionDeliveries,
	recordWorkInteractionDeliveries,
} from "./interaction-deliveries";
import { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";

const USER = { type: "user" as const, id: "user-a" };
const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";

function fixture(extraAnswers = 0) {
	const sqlite = createMigratedSqlite();
	sqlite
		.prepare(
			"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
		)
		.run();
	sqlite
		.prepare(
			"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ('work','org','Work',?,'test')",
		)
		.run("2026-10-09T08:00:00.000Z");
	sqlite.exec(`INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('member-a','org','subject-a','user-a','a@example.test','member','active'),
			('member-b','org','subject-b','user-b','b@example.test','member','active');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('cto','org','CTO','cto','active');`);
	const question = sqlite.prepare(`INSERT INTO work_interactions
		(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		VALUES (?,'org','work','question',?,'?','user',?,'user',?,'2026-10-09T09:00:00.000Z',?)`);
	const answer = sqlite.prepare(`INSERT INTO work_interaction_responses
		(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at)
		VALUES (?,'org',?,2,'fence',?,?,?,'answer',?,?,?)`);
	const meta = (sessionId: string | null, host = "claude-code") =>
		JSON.stringify(sessionId ? { sessionId, host } : {});
	question.run("q-os", "Ship it?", USER.id, USER.id, meta(SESSION));
	answer.run(
		"r-os",
		"q-os",
		"user",
		USER.id,
		"Yes, ship",
		1,
		JSON.stringify({ source: "tedix-os" }),
		"2026-10-09T10:00:00.000Z",
	);
	question.run("q-older", "Which branch?", USER.id, USER.id, meta(SESSION));
	answer.run(
		"r-older",
		"q-older",
		"user",
		USER.id,
		"main",
		1,
		"{}",
		"2026-10-09T09:30:00.000Z",
	);
	// Typed in the same chat: already there.
	question.run("q-chat", "Continue?", USER.id, USER.id, meta(SESSION));
	answer.run(
		"r-chat",
		"q-chat",
		"user",
		USER.id,
		"go",
		1,
		JSON.stringify({ source: "user-reply", sessionId: SESSION }),
		"2026-10-09T10:05:00.000Z",
	);
	// Typed in another chat: news to this one.
	question.run(
		"q-codex",
		"Retry?",
		USER.id,
		USER.id,
		meta(OTHER_SESSION, "codex"),
	);
	answer.run(
		"r-codex",
		"q-codex",
		"user",
		USER.id,
		"retry",
		1,
		JSON.stringify({ source: "user-reply", sessionId: SESSION }),
		"2026-10-09T10:10:00.000Z",
	);
	// A closure (metadata.delivery "none"): nothing to deliver or hand off.
	question.run("q-closed", "Status update", USER.id, USER.id, meta(SESSION));
	answer.run(
		"r-closed",
		"q-closed",
		"user",
		USER.id,
		"Status update, not an ask — closed by end-of-day triage",
		1,
		JSON.stringify({ source: "tedix-cli", delivery: "none" }),
		"2026-10-09T10:02:00.000Z",
	);
	// Not a session question, someone else's, and too old.
	question.run("q-plain", "Plain", USER.id, USER.id, meta(null));
	answer.run(
		"r-plain",
		"q-plain",
		"user",
		USER.id,
		"x",
		1,
		"{}",
		"2026-10-09T10:00:00.000Z",
	);
	question.run("q-other", "Theirs", "user-b", "user-b", meta(SESSION));
	answer.run(
		"r-other",
		"q-other",
		"user",
		"user-b",
		"x",
		1,
		"{}",
		"2026-10-09T10:00:00.000Z",
	);
	question.run("q-old", "Old", USER.id, USER.id, meta(SESSION));
	answer.run(
		"r-old",
		"q-old",
		"user",
		USER.id,
		"x",
		1,
		"{}",
		"2026-10-07T10:00:00.000Z",
	);
	// A tedi's auto reply answered q-auto (never the user's answer); the
	// user's later OS correction of it is news to the session.
	question.run(
		"q-auto",
		"Deploy?",
		USER.id,
		USER.id,
		JSON.stringify({
			sessionId: SESSION,
			host: "claude-code",
			schema: "tedix.decision-capture.v1",
			triage: { status: "ok", urgency: "later" },
		}),
	);
	sqlite.exec(`INSERT INTO work_interaction_reply_drafts(id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,delivery,created_at)
		VALUES ('d-1','org','q-auto','tedi','cto','Deploy at noon','Reversible','auto','2026-10-09T10:15:00.000Z')`);
	answer.run(
		"r-auto",
		"q-auto",
		"tedi",
		"cto",
		"Deploy at noon",
		1,
		JSON.stringify({
			source: "auto-reply",
			draftId: "d-1",
			draftOutcome: "auto",
		}),
		"2026-10-09T10:20:00.000Z",
	);
	sqlite
		.prepare(
			`INSERT INTO work_interaction_responses
		(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at)
		VALUES ('r-fix','org','q-auto',3,'fence','user',?,'Hold it','answer',0,?,'2026-10-09T10:25:00.000Z')`,
		)
		.run(USER.id, JSON.stringify({ source: "tedix-os", corrects: "r-auto" }));
	for (let index = 0; index < extraAnswers; index++) {
		const questionId = `q-extra-${index}`;
		question.run(questionId, "Extra question", USER.id, USER.id, meta(SESSION));
		answer.run(
			`r-extra-${index}`,
			questionId,
			"user",
			USER.id,
			"Extra answer",
			1,
			"{}",
			"2026-10-09T10:30:00.000Z",
		);
	}
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

const AFTER = "2026-10-08T12:00:00.000Z";

describe("Work interaction delivery ledger", () => {
	it("lists the caller's undelivered session answers oldest first", async () => {
		const { db } = fixture();
		const rows = await listUndeliveredWorkInteractionResponses(db, {
			orgId: "org",
			actor: USER,
			respondedAfter: AFTER,
		});
		expect(rows.map((row) => row.responseId)).toEqual([
			"r-older",
			"r-os",
			"r-codex",
			"r-fix",
		]);
		expect(rows[1]).toMatchObject({
			interactionId: "q-os",
			subject: "Ship it?",
			body: "Yes, ship",
			sessionId: SESSION,
			host: "claude-code",
		});
		const forSession = await listUndeliveredWorkInteractionResponses(db, {
			orgId: "org",
			actor: USER,
			respondedAfter: AFTER,
			sessionId: OTHER_SESSION,
			host: "codex",
		});
		expect(forSession.map((row) => row.responseId)).toEqual(["r-codex"]);
	});

	it("clamps the undelivered answer limit to 1–100", async () => {
		const { db } = fixture(101);
		const params = { orgId: "org", actor: USER, respondedAfter: AFTER };
		const smallest = await listUndeliveredWorkInteractionResponses(db, {
			...params,
			limit: -1,
		});
		expect(smallest.map((row) => row.responseId)).toEqual(["r-older"]);
		const largest = await listUndeliveredWorkInteractionResponses(db, {
			...params,
			limit: 1000,
		});
		expect(largest).toHaveLength(100);
	});

	it("never lists a closure that asked for no delivery, ledgered or not", async () => {
		const { db } = fixture();
		const ids = async () =>
			(
				await listUndeliveredWorkInteractionResponses(db, {
					orgId: "org",
					actor: USER,
					respondedAfter: AFTER,
					sessionId: SESSION,
				})
			).map((row) => row.responseId);
		expect(await ids()).not.toContain("r-closed");
		const ledgered = await recordWorkInteractionDeliveries(db, {
			orgId: "org",
			actor: USER,
			responseIds: ["r-closed"],
			via: "hook",
			acknowledged: false,
			now: "2026-10-09T11:00:00.000Z",
		});
		expect(ledgered).toHaveLength(1);
		expect(await ids()).not.toContain("r-closed");
	});

	it("records delivery once, then acknowledgement, and drops it from the list", async () => {
		const { db } = fixture();
		const delivered = await recordWorkInteractionDeliveries(db, {
			orgId: "org",
			actor: USER,
			responseIds: ["r-os", "r-older", "r-other", "missing"],
			via: "hook",
			acknowledged: false,
			now: "2026-10-09T11:00:00.000Z",
		});
		// Someone else's answer and an unknown id are ignored.
		expect(delivered.map((row) => row.responseId).sort()).toEqual([
			"r-older",
			"r-os",
		]);
		const again = await recordWorkInteractionDeliveries(db, {
			orgId: "org",
			actor: USER,
			responseIds: ["r-os"],
			via: "supervisor_resume",
			acknowledged: true,
			now: "2026-10-09T11:05:00.000Z",
		});
		expect(again[0]).toMatchObject({
			deliveredAt: "2026-10-09T11:00:00.000Z",
			deliveredVia: "hook",
			acknowledgedAt: "2026-10-09T11:05:00.000Z",
		});
		const rows = await listUndeliveredWorkInteractionResponses(db, {
			orgId: "org",
			actor: USER,
			respondedAfter: AFTER,
		});
		expect(rows.map((row) => row.responseId)).toEqual(["r-codex", "r-fix"]);
		expect(
			await listWorkInteractionDeliveries(db, {
				orgId: "org",
				interactionId: "q-os",
			}),
		).toHaveLength(1);
	});

	it("records a hand-off with its target and Work Item", async () => {
		const { db } = fixture();
		const [row] = await recordWorkInteractionDeliveries(db, {
			orgId: "org",
			actor: USER,
			responseIds: ["r-codex"],
			via: "handoff",
			acknowledged: false,
			handoffTo: "LEARN",
			handoffRef: "work-2",
			now: "2026-10-09T12:10:00.000Z",
		});
		expect(row).toMatchObject({
			deliveredVia: "handoff",
			handoffTo: "LEARN",
			handoffRef: "work-2",
		});
	});

	it("shows the resolving answer's delivery on inbox rows", async () => {
		const { db } = fixture();
		await recordWorkInteractionDeliveries(db, {
			orgId: "org",
			actor: USER,
			responseIds: ["r-os"],
			via: "hook",
			acknowledged: false,
			now: "2026-10-09T11:00:00.000Z",
		});
		const page = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "user",
			targetId: USER.id,
			observedAt: "2026-10-09T12:00:00.000Z",
		});
		const byId = new Map(page.data.map((row) => [row.request.id, row]));
		expect(byId.get("q-os")?.resolution).toMatchObject({
			id: "r-os",
			responderType: "user",
			source: "tedix-os",
			deliveredAt: "2026-10-09T11:00:00.000Z",
			deliveredVia: "hook",
			acknowledgedAt: null,
		});
		expect(byId.get("q-chat")?.resolution).toMatchObject({
			source: "user-reply",
			sessionId: SESSION,
			deliveredAt: null,
		});
	});
});

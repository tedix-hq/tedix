import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { listUndeliveredWorkInteractionResponses } from "./interaction-deliveries";
import { respondToWorkInteraction } from "./interaction-responses";
import {
	countConsecutiveAutoReplies,
	getLatestReplyDraft,
} from "./reply-draft-reads";
import {
	getReplyDraftAcceptance,
	getReplyDraftLeaderboard,
} from "./reply-draft-outcomes";
import {
	insertReplyDraft,
	recordAutoReplyDelivery,
} from "./reply-draft-writes";

const CREATED = "2026-08-20T00:00:00.000Z";
const NOW = "2026-08-20T01:00:00.000Z";
const QUIET = {
	schema: "tedix.decision-capture.v1",
	triage: { status: "ok", urgency: "later", labels: {}, urgentLabels: [] },
};

async function seed() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
		INSERT INTO organizations(id,name,slug) VALUES('foreign','Foreign','foreign');
		INSERT INTO users(id,email) VALUES('user','user@example.com');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member','org','user','user','user@example.com','active');
		INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work','org','Work','completed','hygiene','2026-09-01T00:00:00.000Z','revision-1','${CREATED}');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('drafter','org','Drafter','drafter','active');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('retired','org','Retired','retired','active');
		UPDATE tedis SET retired_at='${CREATED}' WHERE id='retired';
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('alien','foreign','Alien','alien','active');
	`);
	return { engine, db };
}

async function question(
	engine: PostgresTestEngine,
	id: string,
	{
		metadata = QUIET as Record<string, unknown>,
		kind = "question",
		targetType = "user",
		targetId = "user",
		expiresAt = null as string | null,
		createdAt = CREATED,
	} = {},
) {
	await engine.query(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata) VALUES($1,'org','work',$2,'Question','Answer?','system','tedix',$3,$4,$5,$6,$7)",
		[id, kind, targetType, targetId, createdAt, expiresAt, metadata],
	);
}

const draft = (
	overrides: Partial<Parameters<typeof insertReplyDraft>[1]> = {},
) => ({
	id: "draft-1",
	orgId: "org",
	interactionId: "q1",
	drafterId: "drafter",
	body: "Ship it after the migration check passes.",
	rationale: "Matches the board priority and earlier approvals.",
	turnType: "approval",
	now: NOW,
	...overrides,
});

function answer(
	db: Awaited<ReturnType<typeof seed>>["db"],
	interactionId: string,
	overrides: Partial<Parameters<typeof respondToWorkInteraction>[1]> = {},
) {
	return respondToWorkInteraction(db, {
		id: `reply-${interactionId}`,
		orgId: "org",
		interactionId,
		expectedVersion: 1,
		responder: { type: "user", id: "user" },
		responseKind: "answer",
		body: "Answer",
		resolvesRequest: true,
		now: NOW,
		...overrides,
	});
}

const SESSION = { ...QUIET, sessionId: "session-a" };
const at = (minute: number) =>
	`2026-08-20T00:${String(minute).padStart(2, "0")}:00.000Z`;

describe("work interaction reply drafts (migrated Postgres guards)", () => {
	it("reads the newest draft in tenant scope and preserves its gate audit", async () => {
		const { engine, db } = await seed();
		await question(engine, "q1");
		const gate = {
			status: "fail",
			checks: [{ id: "needs_human", p: 0.9, pass: false }],
		};
		await insertReplyDraft(db, draft({ id: "newer", gate, delivery: "auto" }));
		await insertReplyDraft(db, draft({ id: "older", now: at(59) }));
		expect(
			await getLatestReplyDraft(db, { orgId: "org", interactionId: "q1" }),
		).toMatchObject({ id: "newer", gate, delivery: "auto" });
		expect(
			await getLatestReplyDraft(db, { orgId: "foreign", interactionId: "q1" }),
		).toBeNull();
		expect(
			(
				await engine.query(
					"SELECT gate, delivery FROM work_interaction_reply_drafts WHERE id='older'",
				)
			).rows[0],
		).toEqual({ gate: null, delivery: "review" });
	});

	it.each([
		[
			"urgent now, even with an auto draft and gate audit",
			{ metadata: { ...QUIET, triage: { ...QUIET.triage, urgency: "now" } } },
			{ delivery: "auto", gate: { status: "pass" } } as const,
		],
		[
			"urgent labels",
			{
				metadata: {
					...QUIET,
					triage: { ...QUIET.triage, urgentLabels: ["risky_action"] },
				},
			},
		],
		[
			"triage unavailable",
			{
				metadata: {
					...QUIET,
					triage: { ...QUIET.triage, status: "unavailable" },
				},
			},
		],
		["untriaged", { metadata: { schema: QUIET.schema } }],
		["other schema", { metadata: { ...QUIET, schema: "other" } }],
		["not a question", { kind: "input" }],
		["tedi target", { targetType: "tedi", targetId: "drafter" }],
		["expired", { expiresAt: "2026-08-20T00:30:00.000Z" }],
	])(
		"never drafts for a %s interaction",
		async (_label, shape, overrides?: Parameters<typeof draft>[0]) => {
			const { engine, db } = await seed();
			await question(engine, "q1", shape);
			await expect(
				insertReplyDraft(db, draft(overrides)),
			).rejects.toMatchObject({ code: "NOT_ELIGIBLE" });
		},
	);

	it("never drafts for a resolved or missing question", async () => {
		const { engine, db } = await seed();
		await question(engine, "q1");
		await answer(db, "q1");
		await expect(insertReplyDraft(db, draft())).rejects.toMatchObject({
			code: "NOT_ELIGIBLE",
		});
		await expect(
			insertReplyDraft(db, draft({ interactionId: "missing" })),
		).rejects.toThrow();
	});

	it.each(["retired", "alien", "missing"])(
		"rejects drafter %s",
		async (drafterId) => {
			const { engine, db } = await seed();
			await question(engine, "q1");
			await expect(
				insertReplyDraft(db, draft({ drafterId })),
			).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
		},
	);

	it("enforces storage constraints and keeps drafts immutable", async () => {
		const { engine, db } = await seed();
		await question(engine, "q1");
		for (const invalid of [
			{ body: "x".repeat(6001) },
			{ rationale: "x".repeat(2001) },
			{ turnType: "x".repeat(65) },
		]) {
			await expect(insertReplyDraft(db, draft(invalid))).rejects.toThrow();
		}
		await expect(
			engine.exec(
				`INSERT INTO work_interaction_reply_drafts(id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,delivery,created_at) VALUES('bad-delivery','org','q1','tedi','drafter','b','r','send','${NOW}')`,
			),
		).rejects.toMatchObject({ code: "23514" });
		await insertReplyDraft(db, draft());
		await expect(
			engine.exec("UPDATE work_interaction_reply_drafts SET delivery='auto'"),
		).rejects.toThrow(/reply drafts are immutable/);
		await expect(
			engine.exec("DELETE FROM work_interaction_reply_drafts"),
		).rejects.toThrow(/reply drafts are immutable/);
	});

	it("measures acceptance per turn type from cited responses", async () => {
		const { engine, db } = await seed();
		const outcomes: Array<[string, string | null, string | null]> = [
			["q1", "approval", "accepted"],
			["q2", "approval", "accepted"],
			["q3", "approval", "edited"],
			["q4", "status", "replaced"],
			["q5", "status", null],
			["q6", null, "accepted"],
		];
		for (const [id, turnType, outcome] of outcomes) {
			await question(engine, id);
			await insertReplyDraft(
				db,
				draft({ id: `d-${id}`, interactionId: id, turnType }),
			);
			if (outcome)
				await answer(db, id, {
					metadata: { draftId: `d-${id}`, draftOutcome: outcome, editRatio: 0 },
				});
		}
		const rows = await getReplyDraftAcceptance(
			db,
			{ orgId: "org", targetUserId: "user" },
			{ minRate: 0.6, minDrafts: 3 },
		);
		expect(rows).toMatchObject([
			{
				turnType: "approval",
				drafts: 3,
				decided: 3,
				accepted: 2,
				edited: 1,
				replaced: 0,
				rate: 2 / 3,
				eligible: true,
				autoSent: 0,
			},
			{
				turnType: "status",
				drafts: 2,
				decided: 1,
				accepted: 0,
				edited: 0,
				replaced: 1,
				rate: 0,
				eligible: false,
			},
			{
				turnType: null,
				drafts: 1,
				decided: 1,
				accepted: 1,
				edited: 0,
				replaced: 0,
				rate: 1,
				eligible: false,
			},
		]);
		expect(
			await getReplyDraftAcceptance(
				db,
				{
					orgId: "org",
					targetUserId: "user",
					since: "2026-08-20T03:00:00.000Z",
				},
				{ minRate: 0.6, minDrafts: 3 },
			),
		).toEqual([]);
		expect(
			await getReplyDraftAcceptance(
				db,
				{ orgId: "org", targetUserId: "someone-else" },
				{ minRate: 0.6, minDrafts: 3 },
			),
		).toEqual([]);
	});
});

describe("consecutive auto replies per session", () => {
	async function turn(
		engine: PostgresTestEngine,
		db: Awaited<ReturnType<typeof seed>>["db"],
		index: number,
		{
			delivery = "auto" as "auto" | "review" | null,
			userReply = false,
			metadata = SESSION as Record<string, unknown>,
		} = {},
	) {
		const id = `q${index}`;
		await question(engine, id, { metadata, createdAt: at(index) });
		if (delivery)
			await insertReplyDraft(
				db,
				draft({ id: `d${index}`, interactionId: id, delivery, now: at(index) }),
			);
		if (userReply)
			await answer(db, id, {
				metadata: { source: "user-reply", sessionId: SESSION.sessionId },
				now: at(index),
			});
	}

	const count = (
		db: Awaited<ReturnType<typeof seed>>["db"],
		index: number,
		limit: number,
		targetUserId = "user",
	) =>
		countConsecutiveAutoReplies(db, {
			orgId: "org",
			interactionId: `q${index}`,
			targetUserId,
			sessionId: SESSION.sessionId,
			createdAt: at(index),
			limit,
		});

	it("stops the auto-reply streak at a review draft or the requested limit", async () => {
		const { engine, db } = await seed();
		await turn(engine, db, 1);
		await turn(engine, db, 2, { delivery: "review" });
		await turn(engine, db, 3);
		await turn(engine, db, 4);
		await turn(engine, db, 5);
		expect(await count(db, 5, 10)).toBe(2);
		expect(await count(db, 5, 1)).toBe(1);
	});

	it("resets after a user reply and ignores other sessions and users", async () => {
		const { engine, db } = await seed();
		await turn(engine, db, 1);
		await turn(engine, db, 2);
		await turn(engine, db, 3, { userReply: true });
		await turn(engine, db, 4, {
			metadata: { ...QUIET, sessionId: "session-b" },
		});
		await turn(engine, db, 5);
		await turn(engine, db, 6, { delivery: null });
		// q3 had an auto draft but the user answered it: the walk stops there.
		expect(await count(db, 6, 10)).toBe(1);
		expect(await count(db, 6, 10, "someone-else")).toBe(0);
	});
});

describe("auto-send acceptance metrics", () => {
	it("reports auto sends, follow-ups and overrides on the same or next question", async () => {
		const { engine, db } = await seed();
		for (const index of [1, 2, 3, 4, 5, 6])
			await question(engine, `q${index}`, {
				metadata: SESSION,
				createdAt: at(index),
			});
		for (const [index, delivery] of [
			[1, "auto"],
			[3, "auto"],
			[4, "auto"],
			[5, "review"],
		] as const)
			await insertReplyDraft(
				db,
				draft({
					id: `d${index}`,
					interactionId: `q${index}`,
					delivery,
					turnType: "continue",
				}),
			);
		// q2 follows q1, q3 overrides itself, and q6 is too late to override q4.
		for (const [index, replyClass] of [
			[2, "continue"],
			[3, "correction"],
			[6, "challenge"],
		] as const)
			await answer(db, `q${index}`, {
				metadata: {
					source: "user-reply",
					sessionId: SESSION.sessionId,
					replyClass,
				},
				now: at(index + 1),
			});
		const [row] = await getReplyDraftAcceptance(
			db,
			{ orgId: "org", targetUserId: "user" },
			{ minRate: 0.9, minDrafts: 50 },
		);
		expect(row).toMatchObject({
			turnType: "continue",
			drafts: 4,
			autoSent: 3,
			autoFollowedUp: 2,
			overridden: 1,
			overrideRate: 1 / 3,
		});
	});

	it("counts an agent decline as an override and a question as neither", async () => {
		const { engine, db } = await seed();
		await question(engine, "q1", { metadata: SESSION, createdAt: at(1) });
		await question(engine, "q2", {
			metadata: {
				...SESSION,
				priorDraft: {
					draftId: "d1",
					draftOutcome: "rejected",
					reason: "already shipped",
				},
			},
			createdAt: at(2),
		});
		await question(engine, "q3", { metadata: SESSION, createdAt: at(3) });
		for (const [id, interactionId] of [
			["d1", "q1"],
			["d3", "q3"],
		])
			await insertReplyDraft(
				db,
				draft({ id, interactionId, delivery: "auto", turnType: "continue" }),
			);
		await answer(db, "q3", {
			metadata: {
				source: "user-reply",
				sessionId: SESSION.sessionId,
				replyClass: "question",
			},
			now: at(4),
		});
		const [row] = await getReplyDraftAcceptance(
			db,
			{ orgId: "org", targetUserId: "user" },
			{ minRate: 0.9, minDrafts: 50 },
		);
		expect(row).toMatchObject({
			autoSent: 2,
			autoFollowedUp: 1,
			overridden: 1,
		});
	});
});

describe("reply draft leaderboard", () => {
	it("ranks tedis by replies that stood, this week and today", async () => {
		const { engine, db } = await seed();
		await engine.exec(
			"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('cto','org','CTO','cto','active')",
		);
		// Drafter: one accepted, one edited, both 60 s after the question.
		for (const [id, outcome] of [
			["q1", "accepted"],
			["q2", "edited"],
		] as const) {
			await question(engine, id);
			await insertReplyDraft(
				db,
				draft({
					id: `d-${id}`,
					interactionId: id,
					now: "2026-08-20T00:01:00.000Z",
				}),
			);
			await answer(db, id, {
				metadata: { draftId: `d-${id}`, draftOutcome: outcome, editRatio: 0 },
			});
		}
		// CTO: two auto replies nobody overrode, the newer one today.
		for (const [id, now] of [
			["q3", "2026-08-20T00:02:00.000Z"],
			["q4", "2026-08-21T00:02:00.000Z"],
		] as const) {
			await question(engine, id);
			await insertReplyDraft(
				db,
				draft({
					id: `d-${id}`,
					interactionId: id,
					drafterId: "cto",
					delivery: "auto",
					now,
				}),
			);
		}
		const rows = await getReplyDraftLeaderboard(db, {
			orgId: "org",
			targetUserId: "user",
			since: "2026-08-19T00:00:00.000Z",
			todaySince: "2026-08-21T00:00:00.000Z",
		});
		expect(rows.map((row) => row.name)).toEqual(["CTO", "Drafter"]);
		expect(rows[0]).toMatchObject({
			week: { answered: 2, autoSent: 2, stood: 2, corrected: 0 },
			today: { answered: 1, autoSent: 1, stood: 1, corrected: 0 },
		});
		expect(rows[1]).toMatchObject({
			tediId: "drafter",
			week: { answered: 2, stood: 1, corrected: 1, avgReplySeconds: 60 },
			today: { answered: 0, stood: 0, avgReplySeconds: null },
		});
	});
});

describe("auto reply delivery (migrated Postgres guards)", () => {
	const sessionMetadata = {
		...QUIET,
		sessionId: "11111111-1111-4111-8111-111111111111",
		host: "claude-code",
	};
	const requestState = async (engine: PostgresTestEngine) =>
		(
			await engine.query(
				"SELECT status, version::int FROM work_interactions WHERE id='q1'",
			)
		).rows[0];
	const delivery = {
		orgId: "org",
		interactionId: "q1",
		draftId: "draft-1",
		actor: { type: "user" as const, id: "user" },
		via: "hook" as const,
		responseId: "auto-1",
		now: "2026-08-20T01:05:00.000Z",
	};

	async function seedAutoDraft() {
		const fixture = await seed();
		await question(fixture.engine, "q1", { metadata: sessionMetadata });
		await insertReplyDraft(fixture.db, draft({ delivery: "auto" }));
		return fixture;
	}

	it("leaves the request and delivery ledger untouched when a cited source changed", async () => {
		const { engine, db } = await seed();
		const outputId = "00000000-0000-4000-8000-000000000001";
		const revisionId = "00000000-0000-4000-8000-000000000002";
		await engine.query(
			"INSERT INTO workspace_output_index (id,organization_id,workspace_id,output_id,revision,revision_id,is_current,output_kind,title,status,output_created_by_kind,output_created_by_id,output_created_at,revision_created_by_kind,revision_created_by_id,revision_created_at,updated_at) VALUES ('index-row','org','workspace',$1,1,$2,1,'document','Current resource state','active','user','user','2026-08-20T00:00:00.000Z','user','user','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
			[outputId, revisionId],
		);
		await question(engine, "q1", {
			metadata: {
				...QUIET,
				decisionSources: [{ kind: "output", id: outputId, revisionId }],
			},
		});
		await insertReplyDraft(db, draft({ delivery: "auto" }));
		await engine.query(
			"UPDATE workspace_output_index SET revision_id=$1 WHERE output_id=$2",
			[outputId, outputId],
		);
		await expect(recordAutoReplyDelivery(db, delivery)).rejects.toThrow(
			/sources changed/,
		);
		expect(await requestState(engine)).toEqual({ status: "open", version: 1 });
		expect(
			(
				await engine.query(
					"SELECT id FROM work_interaction_responses WHERE interaction_id='q1'",
				)
			).rows,
		).toEqual([]);
		expect(
			(
				await engine.query(
					"SELECT response_id FROM work_interaction_deliveries WHERE interaction_id='q1'",
				)
			).rows,
		).toEqual([]);
	});

	it("commits the answer and delivery even when the graph write fails", async () => {
		const { engine, db } = await seedAutoDraft();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await engine.exec(
				"ALTER TABLE decision_edges ADD CONSTRAINT broken_graph CHECK (false) NOT VALID",
			);
			await recordAutoReplyDelivery(db, delivery);
			expect(await requestState(engine)).toEqual({
				status: "resolved",
				version: 2,
			});
			expect(
				(
					await engine.query(
						"SELECT response_id FROM work_interaction_deliveries WHERE interaction_id='q1'",
					)
				).rows[0],
			).toEqual({ response_id: "auto-1" });
		} finally {
			warn.mockRestore();
		}
	});

	it("answers in the tedi's name once delivered, idempotently, and keeps the delivery", async () => {
		const { engine, db } = await seedAutoDraft();
		const first = await recordAutoReplyDelivery(db, delivery);
		expect(first).toMatchObject({
			created: true,
			response: {
				id: "auto-1",
				responderType: "tedi",
				responderId: "drafter",
				resolvesRequest: true,
				body: draft().body,
				metadata: {
					source: "auto-reply",
					draftId: "draft-1",
					draftOutcome: "auto",
					sessionId: sessionMetadata.sessionId,
					host: "claude-code",
				},
			},
		});
		expect(await requestState(engine)).toEqual({
			status: "resolved",
			version: 2,
		});
		expect(
			(
				await engine.query(
					"SELECT to_id FROM decision_edges WHERE kind='card_answers' AND from_id='q1'",
				)
			).rows,
		).toEqual([{ to_id: "auto-1" }]);
		// A second report returns the stored answer and the first delivery.
		const again = await recordAutoReplyDelivery(db, {
			...delivery,
			responseId: "auto-2",
			via: "codex_queue",
			now: "2026-08-20T01:06:00.000Z",
		});
		expect(again).toMatchObject({
			created: false,
			deliveredAt: delivery.now,
			deliveredVia: "hook",
			response: { id: "auto-1" },
		});
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM work_interaction_responses WHERE interaction_id='q1'",
				)
			).rows[0],
		).toEqual({ n: 1 });
		// The tedi's answer is never listed as the user's undelivered answer.
		expect(
			await listUndeliveredWorkInteractionResponses(db, {
				orgId: "org",
				actor: { type: "user", id: "user" },
				respondedAfter: CREATED,
			}),
		).toEqual([]);
		// Only the question's own user or asker may record it.
		await engine.exec(
			"INSERT INTO users(id,email) VALUES('other','other@example.com'); INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member-2','org','other','other','other@example.com','active')",
		);
		await expect(
			recordAutoReplyDelivery(db, {
				...delivery,
				actor: { type: "user", id: "other" },
				responseId: "auto-3",
			}),
		).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
	});

	it("rejects a review draft and a tedi answer the trigger cannot trace to an auto draft", async () => {
		const { engine, db } = await seed();
		await question(engine, "q1", { metadata: sessionMetadata });
		await insertReplyDraft(db, draft());
		await expect(recordAutoReplyDelivery(db, delivery)).rejects.toMatchObject({
			code: "NOT_ELIGIBLE",
		});
		await expect(
			engine.query(
				"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES('forged','org','q1',2,'fence','tedi','drafter','Mine','answer',true,$1,$2)",
				[{ draftId: "draft-1", draftOutcome: "auto" }, NOW],
			),
		).rejects.toThrow(/stale or unauthorized/);
		expect(await requestState(engine)).toEqual({ status: "open", version: 1 });
	});

	it("takes the user's later correction, delivers it, and counts the auto reply as corrected", async () => {
		const { engine, db } = await seedAutoDraft();
		await recordAutoReplyDelivery(db, delivery);
		// From Tedix OS, after the tedi answered: a non-resolving correction.
		const correction = await answer(db, "q1", {
			id: "fix-1",
			expectedVersion: 2,
			body: "No, hold the release.",
			metadata: { source: "tedix-os" },
			now: "2026-08-20T02:00:00.000Z",
		});
		expect(correction).toMatchObject({
			resolvesRequest: false,
			metadata: { source: "tedix-os", corrects: "auto-1" },
		});
		expect(await requestState(engine)).toEqual({
			status: "resolved",
			version: 3,
		});
		// It reaches the session through the delivery ledger.
		const pending = await listUndeliveredWorkInteractionResponses(db, {
			orgId: "org",
			actor: { type: "user", id: "user" },
			respondedAfter: CREATED,
		});
		expect(pending.map((entry) => entry.responseId)).toEqual(["fix-1"]);
		const [score] = await getReplyDraftLeaderboard(db, {
			orgId: "org",
			targetUserId: "user",
			since: CREATED,
			todaySince: CREATED,
		});
		expect(score?.week).toMatchObject({ stood: 0, corrected: 1 });
		// A correction is fenced like any answer; nobody else may add one.
		await expect(
			answer(db, "q1", {
				id: "fix-2",
				expectedVersion: 2,
				now: "2026-08-20T02:01:00.000Z",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			engine.query(
				"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES('forged','org','q1',4,'fence','tedi','drafter','Mine','answer',false,$1,$2)",
				[{ corrects: "auto-1" }, NOW],
			),
		).rejects.toThrow(/stale or unauthorized/);
		// A question the user answered themselves takes no correction.
		await question(engine, "q2", { metadata: sessionMetadata });
		await answer(db, "q2");
		await expect(
			answer(db, "q2", {
				id: "fix-3",
				expectedVersion: 2,
				now: "2026-08-20T02:03:00.000Z",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

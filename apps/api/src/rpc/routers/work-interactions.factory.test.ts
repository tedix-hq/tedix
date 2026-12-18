import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { expect, it, vi } from "vite-plus/test";
import * as situationalRecall from "../../services/situational-recall";
import type { BaseContext } from "../orpc";
import { workInteractionsContractRouter } from "./work-interactions";
import { waitProcedure } from "./work-items/wait";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";

function fixture(publish?: (request: Request) => Promise<Response>) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,?,?,'test')",
		)
		.run(
			WORK_ITEM_ID,
			ORG_ID,
			"Targeted interaction",
			"2026-08-21T00:00:00.000Z",
		);
	const insertMember = sqlite.prepare(`INSERT INTO organization_members
		(id,organization_id,user_id,descope_user_id,email,role,status)
		VALUES (?,?,?,?,?,?,'active')`);
	insertMember.run(
		"membership-owner",
		ORG_ID,
		"owner-id",
		"owner-sub",
		"owner@tedix.test",
		"owner",
	);
	insertMember.run(
		"membership-target",
		ORG_ID,
		"target-id",
		"target-sub",
		"target@tedix.test",
		"admin",
	);
	insertMember.run(
		"membership-other",
		ORG_ID,
		"other-id",
		"other-sub",
		"other@tedix.test",
		"member",
	);
	const facade = createD1Facade(sqlite);
	const clientFor = (identity: {
		userId: string;
		sub: string;
		role: "owner" | "admin" | "member";
	}) =>
		createRouterClient(
			{ ...workInteractionsContractRouter, wait: waitProcedure },
			{
				context: {
					authType: "user",
					db: createDbClient(facade),
					env: {
						ENVIRONMENT: "test",
						DB: facade,
						...(publish ? { MCP_SERVICE: { fetch: publish } } : {}),
					} as CloudflareEnv,
					headers: new Headers(),
					organizationId: ORG_ID,
					url: new URL("https://api.tedix.test/rpc/work-interactions"),
					userId: identity.userId,
					userRole: identity.role,
					user: {
						aud: "test",
						dct: "tenant-1",
						exp: 2,
						iat: 1,
						iss: "https://auth.tedix.test",
						permissions: [],
						roles: [],
						sub: identity.sub,
					},
				} as BaseContext,
			},
		);
	return {
		sqlite,
		owner: clientFor({ userId: "owner-id", sub: "owner-sub", role: "owner" }),
		target: clientFor({
			userId: "target-id",
			sub: "target-sub",
			role: "admin",
		}),
		other: clientFor({ userId: "other-id", sub: "other-sub", role: "member" }),
	};
}

async function createTargetedInteraction(
	owner: ReturnType<typeof fixture>["owner"],
) {
	return owner.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "Need an exact answer",
		prompt: "Review the admission evidence.",
		requestedFrom: { type: "user", id: "target-id" },
	});
}

it("lists a session question's undelivered answer, records its delivery, and shows the state", async () => {
	const { owner, target, other, sqlite } = fixture();
	const session = "11111111-1111-4111-8111-111111111111";
	// Decision capture: the user asks themselves on behalf of their session.
	const question = await target.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "repo · claude-code waiting: Ship it?",
		prompt: "Ship it?",
		metadata: { sessionId: session, host: "claude-code" },
		requestedFrom: { type: "user", id: "target-id" },
	});
	const responseId = "00000000-0000-4000-8000-0000000000aa";
	sqlite
		.prepare(
			`INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at)
			VALUES (?,?,?,2,'fence','user','target-id','Yes, ship','answer',1,'{}',?)`,
		)
		.run(responseId, ORG_ID, question.id, new Date().toISOString());

	const pending = await target.listUndelivered({ sessionId: session });
	expect(pending.data).toEqual([
		expect.objectContaining({
			responseId,
			requestId: question.id,
			subject: "repo · claude-code waiting: Ship it?",
			body: "Yes, ship",
			sessionId: session,
			host: "claude-code",
		}),
	]);
	expect((await other.listUndelivered({})).data).toEqual([]);
	expect(
		(await target.get({ requestId: question.id })).request.metadata?.delivery,
	).toMatchObject({ state: "saved", deliveredAt: null });

	// Someone else cannot record it.
	expect(
		(await other.ackDelivery({ responseIds: [responseId], via: "hook" })).data,
	).toEqual([]);
	await expect(
		target.ackDelivery({
			responseIds: [responseId],
			via: "hook",
			handoffTo: "LEARN",
		}),
	).rejects.toThrow(/only valid with via=handoff/);
	const acked = await target.ackDelivery({
		responseIds: [responseId],
		via: "hook",
	});
	expect(acked.data[0]).toMatchObject({ responseId, via: "hook" });
	expect((await target.listUndelivered({})).data).toEqual([]);
	const inbox = await target.listInbox({});
	expect(
		inbox.data.find((row) => row.request.id === question.id)?.request.metadata
			?.delivery,
	).toMatchObject({ state: "delivered", via: "hook" });
	await target.ackDelivery({
		responseIds: [responseId],
		via: "hook",
		acknowledged: true,
	});
	expect(
		(await owner.listAudit({})).data.find(
			(row) => row.request.id === question.id,
		)?.request.metadata?.delivery,
	).toMatchObject({ state: "acknowledged" });
});

it("a request wait finds its answer behind 51 older undelivered session answers", async () => {
	const { target, sqlite } = fixture();
	const sessionId = "busy-session";
	const request = await target.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		subject: "Ready?",
		prompt: "Are we ready?",
		reason: "Only the asked person can decide this.",
		metadata: { sessionId },
		requestedFrom: { type: "user", id: "target-id" },
	});
	const insertRequest = sqlite.prepare(`INSERT INTO work_interactions
		(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		VALUES (?,?,?,'question','Earlier question','Ready?','user','target-id','user','target-id',?,?)`);
	const insertAnswer = sqlite.prepare(`INSERT INTO work_interaction_responses
		(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
		VALUES (?,?,?,2,'fence','user','target-id','Yes','answer',1,?)`);
	const earlier = new Date(Date.now() - 60_000).toISOString();
	for (let index = 0; index < 51; index++) {
		const earlierId = crypto.randomUUID();
		insertRequest.run(
			earlierId,
			ORG_ID,
			WORK_ITEM_ID,
			earlier,
			JSON.stringify({ sessionId }),
		);
		insertAnswer.run(crypto.randomUUID(), ORG_ID, earlierId, earlier);
	}
	expect(
		(await target.listUndelivered({ sessionId, limit: 100 })).data,
	).toHaveLength(51);
	const baseline = await target.wait({
		interactionId: request.id,
		timeoutMs: 0,
	});
	expect(baseline).toMatchObject({ reason: "timeout", changes: [] });

	const answerId = crypto.randomUUID();
	insertAnswer.run(answerId, ORG_ID, request.id, new Date().toISOString());
	const resolved = await target.wait({
		interactionId: request.id,
		cursor: baseline.cursor,
		timeoutMs: 0,
	});
	expect(resolved).toMatchObject({
		reason: "changed",
		changes: [
			{ kind: "event", id: request.id, type: "interaction.resolved" },
			{ kind: "response", id: answerId, type: "answer" },
		],
	});
	expect(
		await target.wait({
			interactionId: request.id,
			cursor: resolved.cursor,
			timeoutMs: 0,
		}),
	).toMatchObject({
		reason: "changed",
		changes: [{ kind: "response", id: answerId, type: "answer" }],
	});
});

it("records an auto draft's delivery as the tedi's answer, once, for the asked user only", async () => {
	const { target, other, sqlite } = fixture();
	const session = "11111111-1111-4111-8111-111111111111";
	sqlite
		.prepare(
			"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES (?,?,?,?,'active')",
		)
		.run("00000000-0000-4000-8000-00000000c0c0", ORG_ID, "CTO", "cto");
	const question = await target.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "repo · claude-code waiting: Deploy?",
		prompt: "Deploy?",
		metadata: { sessionId: session, host: "claude-code" },
		requestedFrom: { type: "user", id: "target-id" },
	});
	const draftId = "00000000-0000-4000-8000-0000000000dd";
	// Seed the draft directly; draft triage and admission are outside this suite.
	sqlite.exec("DROP TRIGGER work_interaction_reply_draft_insert_guard");
	sqlite
		.prepare(
			`INSERT INTO work_interaction_reply_drafts (id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,delivery,created_at)
			VALUES (?,?,?,'tedi','00000000-0000-4000-8000-00000000c0c0','Deploy at noon.','Quiet window.','continue','auto',?)`,
		)
		.run(draftId, ORG_ID, question.id, new Date().toISOString());
	await expect(
		other.recordDraftDelivery({
			requestId: question.id,
			draftId,
			via: "hook",
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const first = await target.recordDraftDelivery({
		requestId: question.id,
		draftId,
		via: "hook",
	});
	expect(first).toMatchObject({
		created: true,
		via: "hook",
		response: {
			requestId: question.id,
			respondedByType: "tedi",
			respondedById: "00000000-0000-4000-8000-00000000c0c0",
			resolvesRequest: true,
			body: "Deploy at noon.",
			metadata: { draftId, draftOutcome: "auto", sessionId: session },
		},
	});
	expect(first.deliveredAt).not.toBeNull();
	const again = await target.recordDraftDelivery({
		requestId: question.id,
		draftId,
		via: "codex_queue",
	});
	expect(again).toMatchObject({
		created: false,
		via: "hook",
		response: { id: first.response.id },
	});
	// The tedi's answer is never the user's own undelivered answer.
	expect((await target.listUndelivered({ sessionId: session })).data).toEqual(
		[],
	);
});

it("projects targeted open inbox prompts and strips metadata/drafts with truthful continuation", async () => {
	const { owner, target, other, sqlite } = fixture();
	for (let i = 0; i < 6; i++)
		await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "question",
			reason: "Only the asked person can decide this.",
			subject: "Bounded",
			// Distinct prompts: identical open asks are reused, not duplicated.
			prompt: `${i}${"p".repeat(i === 0 ? 799 : 800)}`,
			metadata: { policy: "x".repeat(20000) },
			requestedFrom: { type: "user", id: "target-id" },
		});
	const page = await target.listCliInboxProjection({
		workItemId: WORK_ITEM_ID,
	});
	expect(page.data).toHaveLength(5);
	expect(page.hasMore).toBe(true);
	expect(page.nextCursor).not.toBeNull();
	for (const row of page.data) {
		expect(row.request.prompt.length).toBeLessThanOrEqual(800);
		expect(row.request).not.toHaveProperty("metadata");
		expect(row).not.toHaveProperty("latestDraft");
		expect(row.canRespond).toBe(true);
	}
	const last = await target.listCliInboxProjection({
		workItemId: WORK_ITEM_ID,
		cursor: page.nextCursor!,
	});
	expect(last.data).toHaveLength(1);
	expect(last.hasMore).toBe(false);
	expect(last.nextCursor).toBeNull();
	expect(
		[...page.data, ...last.data].filter((row) => row.request.promptComplete),
	).toHaveLength(1);
	expect(
		(await other.listCliInboxProjection({ workItemId: WORK_ITEM_ID })).data,
	).toEqual([]);
	const request = await createTargetedInteraction(owner);
	// Seed the draft directly; draft triage and admission are outside this suite.
	sqlite.exec("DROP TRIGGER work_interaction_reply_draft_insert_guard");
	sqlite
		.prepare(
			"INSERT INTO work_interaction_reply_drafts(id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,delivery,created_at) VALUES (?,?,?,'tedi','drafter','Reply','Reason','approval',?,?)",
		)
		.run(
			"00000000-0000-4000-8000-000000000099",
			ORG_ID,
			request.id,
			"auto",
			"2026-10-07T00:00:00.000Z",
		);
	expect(
		(await target.get({ requestId: request.id })).latestDraft,
	).toMatchObject({
		body: "Reply",
		delivery: "auto",
		drafterName: null,
		gate: null,
	});
	// Drafts are append-only: a newer draft replaces the latest one.
	sqlite
		.prepare(
			"INSERT INTO work_interaction_reply_drafts(id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,delivery,created_at) VALUES (?,?,?,'tedi','drafter','Reply','Reason','approval',?,?)",
		)
		.run(
			"00000000-0000-4000-8000-00000000009a",
			ORG_ID,
			request.id,
			"review",
			"2026-10-08T00:00:00.000Z",
		);
	expect(
		(await target.get({ requestId: request.id })).latestDraft?.delivery,
	).toBe("review");
});

it("shows stored attention as metadata.attention and keeps fyi turns out of urgent", async () => {
	const { owner, target, sqlite } = fixture();
	const urgent = {
		schema: "tedix.decision-capture.v1",
		triage: { status: "ok", urgency: "now", urgentLabels: ["risky_action"] },
	};
	const ask = await owner.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "Ask",
		prompt: "Deploy now?",
		metadata: urgent,
		requestedFrom: { type: "user", id: "target-id" },
	});
	const update = await owner.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "Update",
		prompt: "Deployed; checks green.",
		metadata: urgent,
		requestedFrom: { type: "user", id: "target-id" },
	});
	const insert = sqlite.prepare(
		"INSERT INTO work_interaction_attention (org_id,interaction_id,kind,need,asks,decided_at) VALUES (?,?,?,?,?,?)",
	);
	insert.run(ORG_ID, ask.id, "needs_you", "Approve the deploy.", 0.9, "t");
	insert.run(ORG_ID, update.id, "fyi", null, 0.1, "t");
	const now = await target.listInbox({ urgency: "now" });
	expect(now.data.map((row) => row.request.id)).toEqual([ask.id]);
	expect(now.data[0]?.request.metadata?.attention).toEqual({
		kind: "needs_you",
		need: "Approve the deploy.",
	});
	expect(now.data[0]?.request.metadata?.neededFromYou).toBe(
		"Approve the deploy.",
	);
	expect(
		(await target.get({ requestId: update.id })).request.metadata?.attention,
	).toEqual({ kind: "fyi", need: null });
});

it("requires messaging scope and a verified active actor for compact inbox", async () => {
	const { sqlite } = fixture();
	const facade = createD1Facade(sqlite);
	function keyClient(scopes: string[]) {
		return createRouterClient(workInteractionsContractRouter, {
			context: {
				authType: "apikey",
				apiKey: {
					id: "fictional-key",
					name: "projection",
					organizationId: ORG_ID,
					scopes,
				},
				db: createDbClient(facade),
				env: { DB: facade },
				organizationId: ORG_ID,
				headers: new Headers(),
				url: new URL("https://api.test/rpc"),
			} as BaseContext,
		});
	}
	await expect(
		keyClient(["mcp:work.read"]).listCliInboxProjection({}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		keyClient(["mcp:messaging.read"]).listCliInboxProjection({}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("applies class expiry defaults while preserving explicit expiry and later due dates", async () => {
	const { owner } = fixture();
	const input = {
		workItemId: WORK_ITEM_ID,
		kind: "question" as const,
		reason: "Review a support draft.",
		subject: "Review the response?",
		prompt: "The complete proposed support response.",
		metadata: { decisionClass: "support.reply" },
		requestedFrom: { type: "user" as const, id: "target-id" },
	};
	const created = await owner.create(input);
	expect(Date.parse(created.expiresAt!) - Date.parse(created.requestedAt)).toBe(
		3 * 86_400_000,
	);
	const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
	expect((await owner.create({ ...input, expiresAt })).expiresAt).toBe(
		expiresAt,
	);
	const dueAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
	const scheduled = await owner.create({ ...input, dueAt });
	expect(scheduled.dueAt).toBe(dueAt);
	expect(scheduled.expiresAt).toBe(dueAt);
});

it("refreshes only the signed-in recipient's obsolete support cards and reports retirements without creating answers", async () => {
	const { owner, target, sqlite } = fixture();
	const insert =
		sqlite.prepare(`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
	VALUES (?, ?, ?, 'question', 'Support reply', 'Source reply retained', 'user', 'owner-id', 'user', ?, '2026-01-01T00:00:00.000Z', ?)`);
	for (const [id, version, recipient] of [
		["old", 2, "target-id"],
		["current", 3, "target-id"],
		["other-old", 2, "other-id"],
		["other-current", 3, "other-id"],
	] as const)
		insert.run(
			id,
			ORG_ID,
			WORK_ITEM_ID,
			recipient,
			JSON.stringify({
				source: "support-draft",
				supportTicketId: "ticket",
				supportVersion: version,
			}),
		);
	const refreshed = await target.refreshDecisionSources({});
	expect(refreshed).toMatchObject({
		created: 0,
		superseded: 1,
		hasMore: false,
	});
	expect((await target.refreshDecisionSources({})).superseded).toBe(0);
	expect((await owner.refreshDecisionSources({})).superseded).toBe(0);
	expect(
		sqlite
			.prepare("SELECT status FROM work_interactions WHERE id='other-old'")
			.get()?.status,
	).toBe("open");
	expect(
		sqlite
			.prepare("SELECT COUNT(*) AS count FROM work_interaction_responses")
			.get()?.count,
	).toBe(0);
	expect(
		sqlite.prepare("SELECT COUNT(*) AS count FROM work_interactions").get()
			?.count,
	).toBe(4);
});

it("leaves ordinary user questions and handoffs open unless expiry is explicitly requested", async () => {
	const { owner } = fixture();
	for (const kind of ["question", "handoff"] as const) {
		const input = {
			workItemId: WORK_ITEM_ID,
			kind,
			reason: "Choose a supplier for the fictional orchard.",
			subject: "Which supplier?",
			prompt: "Choose Cedar or Pine.",
			requestedFrom: { type: "user" as const, id: "target-id" },
		};
		expect((await owner.create(input)).expiresAt).toBeNull();
		const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
		expect((await owner.create({ ...input, expiresAt })).expiresAt).toBe(
			expiresAt,
		);
	}
});

it("creates a handoff with recall unavailable and logs one warning when recall fails", async () => {
	const { owner } = fixture();
	const prompt = "Review the admission evidence.";
	const harness = "opencode";
	const errorMessage = "Network connection lost";
	const recall = vi
		.spyOn(situationalRecall, "recallDispatchBrief")
		.mockRejectedValueOnce(new Error(errorMessage));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const handoff = await owner.create({
			workItemId: WORK_ITEM_ID,
			kind: "handoff",
			subject: "Review admission",
			prompt,
			requestedFrom: { type: "user", id: "target-id" },
			metadata: { laneRequest: { harness } },
		});

		expect(handoff.prompt).toBe(prompt);
		expect(handoff.metadata?.lessonRecall).toEqual({
			status: "unavailable",
			dispatchPath: "tedix_interaction",
		});
		expect(warn.mock.calls).toEqual([
			[
				"[work-interaction] lesson recall failed",
				{ orgId: ORG_ID, harness, errorMessage },
			],
		]);
	} finally {
		warn.mockRestore();
		recall.mockRestore();
	}
});

it("scopes native provider approval Decisions to a live Attempt and expires them when replaced", async () => {
	const { owner, target, sqlite } = fixture();
	const attempt1 = "11111111-1111-4111-8111-111111111201";
	const attempt2 = "11111111-1111-4111-8111-111111111202";
	const leaseExpiry = new Date(Date.now() + 600_000).toISOString();
	const approvalExpiry = new Date(Date.now() + 180_000).toISOString();
	// Seed live Attempts directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	sqlite
		.prepare(
			"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES(?,?,?,'external_agent','runner','session-live','codex:live','running',1,'2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z',?)",
		)
		.run(attempt1, WORK_ITEM_ID, ORG_ID, leaseExpiry);

	const makeApprovalInput = (providerRequestId: string, attemptId: string) => ({
		workItemId: WORK_ITEM_ID,
		kind: "question" as const,
		reason: "Live codex Attempt needs approval before running bun test.",
		subject: "Approve codex action",
		prompt: "Codex requested approval to run bun test.",
		requestedFrom: { type: "user" as const, id: "target-id" },
		metadata: {
			nativeProviderApproval: {
				version: 1,
				provider: "codex",
				workItemId: WORK_ITEM_ID,
				attemptId,
				providerRequestId,
				callbackToken: crypto.randomUUID(),
				method: "item/commandExecution/requestApproval",
				summary: "bun test",
				expiresAt: approvalExpiry,
			},
		},
	});

	const liveCard = await owner.create(makeApprovalInput("req-1", attempt1));
	expect(liveCard.expiresAt).toBe(approvalExpiry);

	const { expiresAt: _omitted, ...withoutExpiry } = makeApprovalInput(
		"req-no-expiry",
		attempt1,
	).metadata.nativeProviderApproval;
	await expect(
		owner.create({
			...makeApprovalInput("req-no-expiry", attempt1),
			metadata: { nativeProviderApproval: withoutExpiry },
		}),
	).rejects.toMatchObject({
		code: "UNPROCESSABLE_CONTENT",
		message: expect.stringContaining(
			"metadata.nativeProviderApproval.expiresAt",
		),
	});

	// Replacing Attempt 1 with Attempt 2 blocks creating new cards for Attempt 1
	// and expires/rejects any open card bound to Attempt 1.
	sqlite
		.prepare(
			"UPDATE work_attempts SET runtime_state='expired', outcome='expired', finished_at='2026-10-19T00:00:30.000Z', version=version+1 WHERE id=?",
		)
		.run(attempt1);
	sqlite
		.prepare(
			"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES(?,?,?,'external_agent','runner','session-next','codex:next','running',2,'2026-10-19T00:01:00.000Z','2026-10-19T00:01:00.000Z',?)",
		)
		.run(attempt2, WORK_ITEM_ID, ORG_ID, leaseExpiry);

	await expect(
		owner.create(makeApprovalInput("req-stale", attempt1)),
	).rejects.toMatchObject({ code: "CONFLICT" });

	await expect(
		target.respond({
			requestId: liveCard.id,
			expectedRequestVersion: liveCard.version,
			responseKind: "answer",
			body: "Approve",
			resolvesRequest: true,
			metadata: { optionId: "approve" },
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });

	expect(
		sqlite
			.prepare("SELECT status FROM work_interactions WHERE id=?")
			.get(liveCard.id)?.status,
	).toBe("expired");

	// A card bound to the live replacement Attempt 2 can be answered cleanly.
	const freshCard = await owner.create(makeApprovalInput("req-2", attempt2));
	const answered = await target.respond({
		requestId: freshCard.id,
		expectedRequestVersion: freshCard.version,
		responseKind: "answer",
		body: "Approve",
		resolvesRequest: true,
		metadata: { optionId: "approve" },
	});
	expect(answered.response.body).toBe("Approve");
});

it("logs a failed expiry of a dead native provider approval and still returns CONFLICT", async () => {
	const { owner, target, sqlite } = fixture();
	const attemptId = "11111111-1111-4111-8111-111111111203";
	const leaseExpiry = new Date(Date.now() + 600_000).toISOString();
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	sqlite
		.prepare(
			"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES(?,?,?,'external_agent','runner','session-live','codex:live','running',1,'2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z',?)",
		)
		.run(attemptId, WORK_ITEM_ID, ORG_ID, leaseExpiry);
	const card = await owner.create({
		workItemId: WORK_ITEM_ID,
		kind: "question" as const,
		reason: "Live codex Attempt needs approval before running bun test.",
		subject: "Approve codex action",
		prompt: "Codex requested approval to run bun test.",
		requestedFrom: { type: "user" as const, id: "target-id" },
		metadata: {
			nativeProviderApproval: {
				version: 1,
				provider: "codex",
				workItemId: WORK_ITEM_ID,
				attemptId,
				providerRequestId: "req-fail",
				callbackToken: crypto.randomUUID(),
				method: "item/commandExecution/requestApproval",
				summary: "bun test",
				expiresAt: new Date(Date.now() + 180_000).toISOString(),
			},
		},
	});
	sqlite
		.prepare(
			"UPDATE work_attempts SET runtime_state='expired', outcome='expired', finished_at='2026-10-19T00:00:30.000Z', version=version+1 WHERE id=?",
		)
		.run(attemptId);
	sqlite.exec(
		"CREATE TRIGGER fail_expiry BEFORE UPDATE ON work_interactions BEGIN SELECT RAISE(ABORT, 'expiry write failed'); END",
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await expect(
			target.respond({
				requestId: card.id,
				expectedRequestVersion: card.version,
				responseKind: "answer",
				body: "Approve",
				resolvesRequest: true,
				metadata: { optionId: "approve" },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(warn).toHaveBeenCalledWith(
			"[work-interaction] dead approval expiry failed",
			expect.objectContaining({ interactionId: card.id }),
		);
	} finally {
		warn.mockRestore();
	}
});

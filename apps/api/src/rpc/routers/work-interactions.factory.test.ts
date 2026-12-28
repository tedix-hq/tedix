import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import { expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../test/core-postgres";
import * as situationalRecall from "../../services/situational-recall";
import type { BaseContext } from "../orpc";
import { workInteractionsContractRouter } from "./work-interactions";
import { waitProcedure } from "./work-items/wait";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000002";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const TEDI_ID = "00000000-0000-4000-8000-00000000c0c0";

async function fixture() {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG_ID);
	await core.engine.query(
		"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ($1,$2,$3,$4,'test')",
		[WORK_ITEM_ID, ORG_ID, "Targeted interaction", "2026-08-21T00:00:00.000Z"],
	);
	const context = {
		db: core.db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/work-interactions"),
	};
	async function member(name: string, role: "owner" | "admin" | "member") {
		const userId = `${name}-id`;
		const sub = `${name}-sub`;
		await core.engine.query(
			`${withSignIn("$3", "$4")}
			INSERT INTO organization_members
			(id,organization_id,user_id,email,role,status)
			VALUES ($1,$2,$3,$5,$6,'active')`,
			[`membership-${name}`, ORG_ID, userId, sub, `${name}@tedix.test`, role],
		);
		return createRouterClient(
			{ ...workInteractionsContractRouter, wait: waitProcedure },
			{
				context: {
					...context,
					authType: "user",
					userId,
					userRole: role,
					user: {
						aud: "test",
						dct: "tenant-1",
						exp: 2,
						iat: 1,
						iss: "https://auth.tedix.test",
						permissions: [],
						roles: [],
						sub,
					},
				} satisfies BaseContext,
			},
		);
	}
	return {
		core,
		context,
		owner: await member("owner", "owner"),
		target: await member("target", "admin"),
		other: await member("other", "member"),
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Client = Fixture["owner"];

function ask(
	client: Client,
	input: Partial<Parameters<Client["create"]>[0]> = {},
) {
	return client.create({
		workItemId: WORK_ITEM_ID,
		kind: "question",
		reason: "Only the asked person can decide this.",
		subject: "Need an exact answer",
		prompt: "Review the admission evidence.",
		requestedFrom: { type: "user", id: "target-id" },
		...input,
	});
}

async function seedAutoDraft(core: Fixture["core"], requestId: string) {
	const draftId = crypto.randomUUID();
	// Draft triage and admission are outside this suite.
	await seedUnchecked(
		core.engine,
		`INSERT INTO work_interaction_reply_drafts (id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,turn_type,delivery,created_at)
		VALUES ('${draftId}','${ORG_ID}','${requestId}','tedi','${TEDI_ID}','Deploy at noon.','Quiet window.','continue','auto','${new Date().toISOString()}')`,
	);
	return draftId;
}

it("lists a session question's undelivered answer, records its delivery, and shows the state", async () => {
	const { owner, target, other, core } = await fixture();
	const question = await ask(target, {
		prompt: "Ship it?",
		metadata: { sessionId: SESSION_ID, host: "claude-code" },
	});
	const responseId = "00000000-0000-4000-8000-0000000000aa";
	await core.engine.query(
		`INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at)
		VALUES ($1,$2,$3,2,'fence','user','target-id','Yes, ship','answer',true,'{}',$4)`,
		[responseId, ORG_ID, question.id, new Date().toISOString()],
	);

	const pending = await target.listUndelivered({ sessionId: SESSION_ID });
	expect(pending.data).toEqual([
		expect.objectContaining({
			responseId,
			requestId: question.id,
			body: "Yes, ship",
			workItemId: WORK_ITEM_ID,
		}),
	]);
	expect((await other.listUndelivered({})).data).toEqual([]);
	expect(
		(await target.get({ requestId: question.id })).request.metadata?.delivery,
	).toMatchObject({ state: "saved", deliveredAt: null });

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
	await target.ackDelivery({
		responseIds: [responseId],
		via: "hook",
	});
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
	const { target, core } = await fixture();
	const metadata = { sessionId: SESSION_ID };
	const request = await ask(target, { metadata });
	const insertRequest = (id: string, createdAt: string) =>
		core.engine.query(
			`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ($1,$2,$3,'question','Earlier question','Ready?','user','target-id','user','target-id',$4,$5)`,
			[id, ORG_ID, WORK_ITEM_ID, createdAt, JSON.stringify(metadata)],
		);
	const insertAnswer = (id: string, interactionId: string, at: string) =>
		core.engine.query(
			`INSERT INTO work_interaction_responses
			(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
			VALUES ($1,$2,$3,2,'fence','user','target-id','Yes','answer',true,$4)`,
			[id, ORG_ID, interactionId, at],
		);
	const earlier = new Date(Date.now() - 60_000).toISOString();
	for (let index = 0; index < 51; index++) {
		const earlierId = crypto.randomUUID();
		await insertRequest(earlierId, earlier);
		await insertAnswer(crypto.randomUUID(), earlierId, earlier);
	}
	const baseline = await target.wait({
		interactionId: request.id,
		timeoutMs: 0,
	});

	const answerId = crypto.randomUUID();
	await insertAnswer(answerId, request.id, new Date().toISOString());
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
});

it("lets only the recipient record auto draft delivery as a tedi answer", async () => {
	const { target, other, core } = await fixture();
	await core.engine.query(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ($1,$2,$3,$4,'active')",
		[TEDI_ID, ORG_ID, "CTO", "cto"],
	);
	const question = await ask(target, {
		prompt: "Deploy?",
		metadata: { sessionId: SESSION_ID },
	});
	const draftId = await seedAutoDraft(core, question.id);
	const delivery = { requestId: question.id, draftId, via: "hook" } as const;
	await expect(other.recordDraftDelivery(delivery)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(await target.recordDraftDelivery(delivery)).toMatchObject({
		response: {
			requestId: question.id,
			respondedByType: "tedi",
			respondedById: TEDI_ID,
			resolvesRequest: true,
		},
	});
	// The tedi's answer is never the user's own undelivered answer.
	expect(
		(await target.listUndelivered({ sessionId: SESSION_ID })).data,
	).toEqual([]);
});

it("projects targeted open inbox prompts and strips metadata/drafts with truthful continuation", async () => {
	const { owner, target, other, core } = await fixture();
	const complete = await ask(owner, { prompt: "p".repeat(800) });
	const truncated = await ask(owner, {
		prompt: "p".repeat(801),
		metadata: { policy: "x".repeat(20000) },
	});
	await seedAutoDraft(core, truncated.id);
	const input = { workItemId: WORK_ITEM_ID, limit: 1 };
	const page = await target.listCliInboxProjection(input);
	expect(page).toMatchObject({ hasMore: true, nextCursor: expect.anything() });
	expect(page.data).toHaveLength(1);
	const last = await target.listCliInboxProjection({
		...input,
		cursor: page.nextCursor!,
	});
	expect(last).toMatchObject({ hasMore: false, nextCursor: null });
	expect(last.data).toHaveLength(1);
	const rows = [...page.data, ...last.data];
	expect(
		rows.map(({ request }) => [request.id, request.promptComplete]),
	).toEqual(
		expect.arrayContaining([
			[complete.id, true],
			[truncated.id, false],
		]),
	);
	const compact = rows.find(({ request }) => request.id === truncated.id)!;
	expect(compact.request.prompt).toHaveLength(800);
	expect(compact.request).not.toHaveProperty("metadata");
	expect(compact).not.toHaveProperty("latestDraft");
	expect(compact.canRespond).toBe(true);
	expect((await other.listCliInboxProjection(input)).data).toEqual([]);
});

it("shows stored attention as metadata.attention and keeps fyi turns out of urgent", async () => {
	const { owner, target, core } = await fixture();
	const urgent = {
		schema: "tedix.decision-capture.v1",
		triage: { status: "ok", urgency: "now", urgentLabels: ["risky_action"] },
	};
	const decision = await ask(owner, {
		prompt: "Deploy now?",
		metadata: urgent,
	});
	const update = await ask(owner, {
		prompt: "Deployed; checks green.",
		metadata: urgent,
	});
	const insert = (...params: unknown[]) =>
		core.engine.query(
			"INSERT INTO work_interaction_attention (org_id,interaction_id,kind,need,asks,decided_at) VALUES ($1,$2,$3,$4,$5,$6)",
			params,
		);
	await insert(
		ORG_ID,
		decision.id,
		"needs_you",
		"Approve the deploy.",
		0.9,
		"t",
	);
	await insert(ORG_ID, update.id, "fyi", null, 0.1, "t");
	const now = await target.listInbox({ urgency: "now" });
	expect(now.data.map((row) => row.request.id)).toEqual([decision.id]);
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
	const { context } = await fixture();
	function keyClient(scope: string) {
		return createRouterClient(workInteractionsContractRouter, {
			context: {
				...context,
				authType: "apikey",
				apiKey: {
					id: "fictional-key",
					name: "projection",
					organizationId: ORG_ID,
					scopes: [scope],
				},
			} satisfies BaseContext,
		});
	}
	await expect(
		keyClient("mcp:work.read").listCliInboxProjection({}),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
		data: { reason: "scope_missing" },
	});
	await expect(
		keyClient("mcp:messaging.read").listCliInboxProjection({}),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
		data: { reason: "work_actor_required" },
	});
});

it("applies class expiry defaults while preserving explicit expiry and later due dates", async () => {
	const { owner } = await fixture();
	expect((await ask(owner)).expiresAt).toBeNull();
	const metadata = { decisionClass: "support.reply" };
	const created = await ask(owner, {
		metadata,
		prompt: "Review the support response?",
	});
	expect(Date.parse(created.expiresAt!) - Date.parse(created.requestedAt)).toBe(
		3 * 86_400_000,
	);
	const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
	expect((await ask(owner, { metadata, expiresAt })).expiresAt).toBe(expiresAt);
	const dueAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
	expect((await ask(owner, { metadata, dueAt })).expiresAt).toBe(dueAt);
});

it("refreshes only the signed-in recipient's obsolete support cards and reports retirements without creating answers", async () => {
	const { target, core } = await fixture();
	const insert = (...params: unknown[]) =>
		core.engine.query(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ($1, $2, $3, 'question', 'Support reply', 'Source reply retained', 'user', 'owner-id', 'user', $4, '2026-01-01T00:00:00.000Z', $5)`,
			params,
		);
	for (const [id, version, recipient] of [
		["old", 2, "target-id"],
		["current", 3, "target-id"],
		["other-old", 2, "other-id"],
		["other-current", 3, "other-id"],
	] as const)
		await insert(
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
	expect((await target.refreshDecisionSources({})).superseded).toBe(1);
	expect((await target.refreshDecisionSources({})).superseded).toBe(0);
	expect(
		(
			await core.engine.query(
				"SELECT status FROM work_interactions WHERE id='other-old'",
			)
		).rows,
	).toEqual([{ status: "open" }]);
	expect(
		(
			await core.engine.query(
				"SELECT COUNT(*)::int AS count FROM work_interaction_responses",
			)
		).rows,
	).toEqual([{ count: 0 }]);
});

it("creates a handoff with recall unavailable and logs one warning when recall fails", async () => {
	const { owner } = await fixture();
	const prompt = "Review the admission evidence.";
	const harness = "opencode";
	const errorMessage = "Network connection lost";
	const recall = vi
		.spyOn(situationalRecall, "recallDispatchBrief")
		.mockRejectedValueOnce(new Error(errorMessage));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const handoff = await ask(owner, {
			kind: "handoff",
			prompt,
			metadata: { laneRequest: { harness } },
		});

		expect(handoff).toMatchObject({
			prompt,
			expiresAt: null,
			metadata: { lessonRecall: { status: "unavailable" } },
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

async function approvalFixture() {
	const { owner, target, core } = await fixture();
	const expireAttempt = (id: string) =>
		core.engine.query(
			"UPDATE work_attempts SET runtime_state='expired', outcome='expired', finished_at='2026-10-19T00:00:30.000Z', version=version+1 WHERE id=$1",
			[id],
		);
	async function startAttempt(number: number) {
		const id = crypto.randomUUID();
		// Seed live Attempts directly; admission is outside this suite.
		await seedUnchecked(
			core.engine,
			`INSERT INTO work_attempts
			(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES ('${id}','${WORK_ITEM_ID}','${ORG_ID}','external_agent','runner','session-${number}','codex:${number}','running',${number},'2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z','${new Date(Date.now() + 600_000).toISOString()}')`,
		);
		return id;
	}
	const approvalExpiry = new Date(Date.now() + 180_000).toISOString();
	const approvalMetadata = (attemptId: string) => ({
		version: 1,
		provider: "codex",
		workItemId: WORK_ITEM_ID,
		attemptId,
		providerRequestId: crypto.randomUUID(),
		callbackToken: crypto.randomUUID(),
		method: "item/commandExecution/requestApproval",
		summary: "bun test",
		expiresAt: approvalExpiry,
	});
	const createApproval = (
		nativeProviderApproval: Omit<
			ReturnType<typeof approvalMetadata>,
			"expiresAt"
		> & { expiresAt?: string },
	) =>
		ask(owner, {
			prompt: "Allow Codex to run bun test?",
			metadata: { nativeProviderApproval },
		});
	const answer = (card: Awaited<ReturnType<typeof createApproval>>) =>
		target.respond({
			requestId: card.id,
			expectedRequestVersion: card.version,
			responseKind: "answer",
			body: "Approve",
			resolvesRequest: true,
			metadata: { optionId: "approve" },
		});
	return {
		core,
		startAttempt,
		expireAttempt,
		approvalMetadata,
		createApproval,
		answer,
	};
}

it("scopes native provider approval Decisions to a live Attempt and expires them when replaced", async () => {
	const {
		core,
		startAttempt,
		expireAttempt,
		approvalMetadata,
		createApproval,
		answer,
	} = await approvalFixture();
	const attempt1 = await startAttempt(1);
	const approval = approvalMetadata(attempt1);
	const liveCard = await createApproval(approval);
	expect(liveCard.expiresAt).toBe(approval.expiresAt);

	const { expiresAt: _omitted, ...withoutExpiry } = approvalMetadata(attempt1);
	await expect(createApproval(withoutExpiry)).rejects.toMatchObject({
		code: "UNPROCESSABLE_CONTENT",
		message: expect.stringContaining(
			"metadata.nativeProviderApproval.expiresAt",
		),
	});

	await expireAttempt(attempt1);
	const attempt2 = await startAttempt(2);

	await expect(
		createApproval(approvalMetadata(attempt1)),
	).rejects.toMatchObject({ code: "CONFLICT" });

	await expect(answer(liveCard)).rejects.toMatchObject({ code: "CONFLICT" });

	expect(
		(
			await core.engine.query(
				"SELECT status FROM work_interactions WHERE id=$1",
				[liveCard.id],
			)
		).rows,
	).toEqual([{ status: "expired" }]);

	const freshCard = await createApproval(approvalMetadata(attempt2));
	expect(await answer(freshCard)).toMatchObject({
		response: { resolvesRequest: true },
	});
});

it("logs a failed expiry of a dead native provider approval and still returns CONFLICT", async () => {
	const {
		core,
		startAttempt,
		expireAttempt,
		approvalMetadata,
		createApproval,
		answer,
	} = await approvalFixture();
	const attemptId = await startAttempt(1);
	const card = await createApproval(approvalMetadata(attemptId));
	await expireAttempt(attemptId);
	await core.engine.exec(`
		CREATE FUNCTION fail_expiry_fn() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'expiry write failed'; END $$;
		CREATE TRIGGER fail_expiry BEFORE UPDATE ON work_interactions
		FOR EACH ROW EXECUTE FUNCTION fail_expiry_fn();
	`);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await expect(answer(card)).rejects.toMatchObject({ code: "CONFLICT" });
		expect(warn).toHaveBeenCalledWith(
			"[work-interaction] dead approval expiry failed",
			expect.objectContaining({ interactionId: card.id }),
		);
	} finally {
		warn.mockRestore();
	}
});

it("shortens a question stored over the limit in every list and still opens it", async () => {
	const { owner, target, core } = await fixture();
	const question = await ask(owner, { prompt: "p" });
	const stored = "p".repeat(20_001);
	// Stored text is immutable, so seed the oversized row as a copy.
	const id = crypto.randomUUID();
	await core.engine.query(
		`INSERT INTO work_interactions SELECT (jsonb_populate_record(q,
			jsonb_build_object('id',$1::text,'prompt',$2::text))).*
			FROM work_interactions q WHERE q.id=$3`,
		[id, stored, question.id],
	);
	await owner.cancel({
		requestId: question.id,
		expectedRequestVersion: question.version,
	});
	const lists = [
		await owner.listOutbox({ states: ["open"] }),
		await target.listInbox({ states: ["open"] }),
		await owner.listAudit({ states: ["open"] }),
	];
	for (const { data } of lists) {
		expect(data.map(({ request }) => request.id)).toEqual([id]);
		expect(data[0]!.request.prompt).toHaveLength(20_000);
		expect(data[0]!.request.prompt.endsWith("p…")).toBe(true);
	}
	expect((await target.get({ requestId: id })).request.prompt).toBe(stored);
});

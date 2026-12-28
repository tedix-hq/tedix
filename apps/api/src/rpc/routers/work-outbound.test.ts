import { withSignIn } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import {
	migratedCoreFixture,
	seedUnchecked,
} from "../../../test/core-postgres";
import { describe, expect, it, vi, beforeEach } from "vite-plus/test";
import { type OutboundState } from "@tedix/api-contract/schemas/outbound";
import type { AutomationEvent } from "@tedix/api-contract/schemas/automation-events";
import type { BaseContext } from "../orpc";
import { outboundRouter } from "./work-outbound";
import { saveInteractionResponse } from "./work-interaction-respond";
import { refreshDecisionSourceCards } from "../../services/decision-sources";

const gmail = vi.hoisted(() => ({
	credential: vi.fn(async () => "fictional-token"),
	send: vi.fn(async () => "sent-fictional-message"),
}));
vi.mock("../../services/outbound-gmail", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../services/outbound-gmail")>()),
	outboundGmailCredential: gmail.credential,
	sendOutboundGmail: gmail.send,
}));
const ORG = "11111111-1111-4111-8111-111111111111";
const WORK = "22222222-2222-4222-8222-222222222222";
const REVIEWER = "33333333-3333-4333-8333-333333333333";
const QUESTION = "44444444-4444-4444-8444-444444444444";
const ACCOUNT = "55555555-5555-4555-8555-555555555555";
const OTHER_ORG = "66666666-6666-4666-8666-666666666666";
const OTHER_REVIEWER = "77777777-7777-4777-8777-777777777777";
const pending = { workItemId: WORK, expectedVersion: 1 };
const approveSend = {
	...pending,
	action: "approve_send",
	connectionInstanceId: ACCOUNT,
} as const;
const state: OutboundState = {
	schema: "tedix.outbound.v1",
	draft: {
		channel: "email",
		topic: "partners",
		recipient: "lina@example.test",
		subject: "Thanks",
		body: "Hi Lina, thank you for the conversation. Rosa",
		reasoning: "Requested follow-up",
		sources: [{ uri: "work://fictional", fact: "Lina asked for a summary" }],
		risks: [],
	},
	draftRevision: 1,
	author: { type: "external_agent", id: "fictional-author" },
	ownerUserId: "rosa",
	reviewerTediId: REVIEWER,
	interactionId: QUESTION,
	status: "waiting_on_you",
	review: {
		draftRevision: 1,
		verdict: "ready",
		notes: "Ready for Rosa",
		voice: "Matches Rosa's examples",
		grounding: "Fictional meeting checked",
		risks: "No prices or promises",
		reviewerTediId: REVIEWER,
		reviewedAt: "2026-10-17T10:00:00Z",
	},
};

async function fixture(
	overrides: Partial<OutboundState> = {},
	kind = "question",
) {
	const core = await migratedCoreFixture();
	const { engine } = core;
	await engine.query(
		"INSERT INTO organizations(id,name,slug,metadata) VALUES($1,$2,$3,$4)",
		[
			ORG,
			"Harbor",
			"harbor",
			JSON.stringify({
				outboundReview: {
					routes: [{ channel: "email", reviewerTediId: REVIEWER }],
					gmailProviderId: "fictional-gmail",
				},
			}),
		],
	);
	for (const user of ["rosa", "lina"])
		await engine.query(
			`${withSignIn("$3", "$4")}
			INSERT INTO organization_members(id,organization_id,user_id,email,status,role) VALUES($1,$2,$3,$5,'active','owner')`,
			[`member-${user}`, ORG, user, `${user}-sub`, `${user}@example.test`],
		);
	const insertTedi =
		"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES($1,$2,$3,$4,'active')";
	await engine.query(insertTedi, [
		REVIEWER,
		ORG,
		"Partner reviewer",
		"partner-reviewer",
	]);
	await engine.query(insertTedi, [
		OTHER_REVIEWER,
		ORG,
		"Other reviewer",
		"other-reviewer",
	]);
	await engine.query(
		"INSERT INTO work_items(id,org_id,title,work_kind,created_at,metadata,admission_spec_revision) VALUES($1,$2,$3,'outbound',$4,$5,'test')",
		[
			WORK,
			ORG,
			"Reply to Lina",
			"2026-10-17T10:00:00Z",
			JSON.stringify({ outbound: { ...state, ...overrides } }),
		],
	);
	await engine.query(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at) VALUES($1,$2,$3,$6,'Review reply','Draft','user','rosa','user','rosa',$4,$5)",
		[
			QUESTION,
			ORG,
			WORK,
			"2026-10-17T10:00:00Z",
			overrides.stageExpiresAt ?? null,
			kind,
		],
	);
	const queue = vi.fn(
		async (_event: Extract<AutomationEvent, { kind: "tedi_turn" }>) => {},
	);
	const sendMail = vi.fn(async () => ({ messageId: "author-mail-receipt" }));
	const db = core.db;
	const client = (who = "rosa", organizationId = ORG, tedi = false) =>
		createRouterClient(outboundRouter, {
			context: {
				db,
				authType: tedi ? "tedi" : "user",
				...(tedi
					? {}
					: { userId: who, user: { sub: `${who}-sub` }, userRole: "owner" }),
				organizationId,
				headers: new Headers(
					tedi
						? {
								"X-Service-Binding": "true",
								"X-Tedix-Mcp-Tool-Id": "work:review_outbound_draft",
								"X-Tedix-Tedi-Id": who,
								"X-Tedix-Tedi-Scopes": "mcp:work.write mcp:messaging.read",
							}
						: {},
				),
				url: new URL("https://api.example.test/rpc"),
				env: {
					AUTOMATION_EVENTS: { send: queue },
					EMAIL: { send: sendMail },
					MEMORY_REFLECTION_WORKFLOW: {
						create: async () => ({ id: "fictional-reflection" }),
					},
				},
			} as unknown as BaseContext,
		});
	return { db, engine, client, queue, sendMail };
}

beforeEach(() => {
	gmail.send.mockReset().mockResolvedValue("sent-fictional-message");
	gmail.credential.mockReset().mockResolvedValue("fictional-token");
});

const plainAnswer = (decisionChoice: string) => ({
	requestId: QUESTION,
	expectedRequestVersion: 1,
	responseKind: "answer" as const,
	body:
		decisionChoice === "reject"
			? "Please do not send this."
			: "Approve and send this now.",
	resolvesRequest: true,
	metadata: { decisionChoice },
});

async function answerFixture(who = "rosa", kind = "question") {
	const f = await fixture({}, kind);
	const context = {
		db: f.db,
		authType: "user",
		userId: who,
		user: { sub: `${who}-sub` },
		userRole: "owner",
		organizationId: ORG,
		headers: new Headers(),
		url: new URL("https://api.example.test/rpc"),
		env: { AUTOMATION_EVENTS: { send: f.queue }, EMAIL: { send: f.sendMail } },
	} as unknown as BaseContext;
	return { ...f, context };
}

describe("outbound authorization and delivery", () => {
	it("rejects the draft and resolves its request together through a plain answer", async () => {
		const { context, client, sendMail, engine } = await answerFixture();
		const result = await saveInteractionResponse(
			plainAnswer("reject"),
			context,
		);
		expect(
			(
				await engine.query("SELECT status FROM work_interactions WHERE id=$1", [
					QUESTION,
				])
			).rows[0],
		).toEqual({ status: "resolved" });
		expect(result.response.metadata.action).toBe("reject");
		expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
			"rejected",
		);
		expect(gmail.send).not.toHaveBeenCalled();
		expect(sendMail).not.toHaveBeenCalled();
	});
	it.each(["approve", "approve_send", "approve_manual", "other"])(
		"refuses plain %s without changing or sending anything",
		async (choice) => {
			const { context, client, engine, sendMail } = await answerFixture();
			await expect(
				saveInteractionResponse(plainAnswer(choice), context),
			).rejects.toThrow("Outbound card");
			expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
				"waiting_on_you",
			);
			expect(
				(
					await engine.query(
						"SELECT status,version FROM work_interactions WHERE id=$1",
						[QUESTION],
					)
				).rows[0],
			).toMatchObject({ status: "open", version: 1 });
			expect(gmail.send).not.toHaveBeenCalled();
			expect(sendMail).not.toHaveBeenCalled();
		},
	);
	it("does not let another person reject through a plain answer", async () => {
		const { context, client } = await answerFixture("lina");
		await expect(
			saveInteractionResponse(plainAnswer("reject"), context),
		).rejects.toThrow("another person");
		expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
			"waiting_on_you",
		);
	});
	it("refuses a delegated plain answer even with a trusted approved responder", async () => {
		const { context, client, engine, sendMail } = await answerFixture();
		const delegated = {
			...context,
			authType: "service-binding",
			tediId: REVIEWER,
			userId: undefined,
			user: undefined,
			headers: new Headers({ "X-Tedix-Approved-Work-Responder": "rosa-sub" }),
		} as BaseContext;
		await expect(
			saveInteractionResponse(plainAnswer("reject"), delegated),
		).rejects.toThrow("Use the Outbound card");
		expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
			"waiting_on_you",
		);
		expect(
			(
				await engine.query(
					"SELECT status,version FROM work_interactions WHERE id=$1",
					[QUESTION],
				)
			).rows[0],
		).toMatchObject({ status: "open", version: 1 });
		expect(gmail.send).not.toHaveBeenCalled();
		expect(sendMail).not.toHaveBeenCalled();
	});
	it("lets only one of two simultaneous plain rejections commit", async () => {
		const { context, client, engine } = await answerFixture();
		const results = await Promise.allSettled([
			saveInteractionResponse(plainAnswer("reject"), context),
			saveInteractionResponse(plainAnswer("reject"), context),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
			"rejected",
		);
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM work_interaction_responses WHERE interaction_id=$1",
					[QUESTION],
				)
			).rows[0],
		).toEqual({ n: 1 });
	});
	it("refuses non-resolving plain updates too, before any card effect", async () => {
		const { context, client } = await answerFixture();
		await expect(
			saveInteractionResponse(
				{ ...plainAnswer("approve"), resolvesRequest: false },
				context,
			),
		).rejects.toThrow("Outbound card");
		expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
			"waiting_on_you",
		);
	});
	it.each(["input_provided", "answer"] as const)(
		"accepts only the matching response kind on an input request: %s",
		async (responseKind) => {
			const { context, client, engine, sendMail } = await answerFixture(
				"rosa",
				"input",
			);
			const answer = { ...plainAnswer("reject"), responseKind };
			if (responseKind === "input_provided") {
				const result = await saveInteractionResponse(answer, context);
				expect(result.response.responseKind).toBe("input_provided");
				expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
					"rejected",
				);
			} else {
				await expect(saveInteractionResponse(answer, context)).rejects.toThrow(
					"Outbound card",
				);
				expect((await client().get({ workItemId: WORK })).outbound.status).toBe(
					"waiting_on_you",
				);
				expect(
					(
						await engine.query(
							"SELECT status,version FROM work_interactions WHERE id=$1",
							[QUESTION],
						)
					).rows[0],
				).toMatchObject({ status: "open", version: 1 });
			}
			expect(gmail.send).not.toHaveBeenCalled();
			expect(sendMail).not.toHaveBeenCalled();
		},
	);
	it("keeps the Outbound card rejection working and credits the original author of a legacy draft", async () => {
		const { client, engine } = await fixture();
		expect(
			(await client().act({ ...pending, action: "reject" })).outbound.status,
		).toBe("rejected");
		expect(
			(
				await engine.query(
					"SELECT actor_type,actor_id,cause,body FROM work_interaction_card_revisions WHERE request_id=$1 ORDER BY revision",
					[QUESTION],
				)
			).rows,
		).toEqual([
			{
				actor_type: state.author.type,
				actor_id: state.author.id,
				cause: "initial",
				body: state.draft.body,
			},
		]);
	});
	it("keeps the linked email through refresh and requires fresh review after a recipient edit or early expiry", async () => {
		const { db, client, engine, queue } = await fixture();
		await engine.query(
			"UPDATE work_items SET metadata='{}', disposition='accepted' WHERE id=$1",
			[WORK],
		);
		const staged = await client().submit({
			...pending,
			ownerUserId: "rosa",
			draft: { ...state.draft, subject: "Tedi inbox send test" },
		});
		const id = staged.outbound.interactionId;
		// A copy with identical metadata has no authority from the Work.
		await engine.query(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			 SELECT $2,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata FROM work_interactions WHERE id=$1`,
			[id, crypto.randomUUID()],
		);
		expect(await refreshDecisionSourceCards(db, ORG, "rosa")).toMatchObject({
			scanned: 3,
			superseded: 1,
		});
		const review = {
			draftRevision: 1,
			verdict: "ready",
			notes: "Ready",
			voice: "Checked",
			grounding: "Sources checked",
			risks: "None",
		} as const;
		const reviewed = await client(REVIEWER, ORG, true).review({
			workItemId: WORK,
			expectedVersion: staged.version,
			review,
		});
		expect(reviewed.outbound.review?.verdict).toBe("ready");
		expect((await refreshDecisionSourceCards(db, ORG, "rosa")).superseded).toBe(
			0,
		);
		// The card's metadata keeps the first recipient; the Work holds the edit.
		const edited = await client().act({
			workItemId: WORK,
			expectedVersion: reviewed.version,
			action: "edit",
			draft: { ...reviewed.outbound.draft, recipient: "mara@example.test" },
		});
		expect(edited.outbound).toMatchObject({
			interactionId: id,
			draftRevision: 2,
			review: null,
		});
		expect((await refreshDecisionSourceCards(db, ORG, "rosa")).superseded).toBe(
			0,
		);
		const rereviewed = await client(REVIEWER, ORG, true).review({
			workItemId: WORK,
			expectedVersion: edited.version,
			review: { ...review, draftRevision: 2 },
		});
		expect(rereviewed.outbound).toMatchObject({
			interactionId: id,
			status: "waiting_on_you",
			review: { verdict: "ready", draftRevision: 2 },
		});
		await engine.query(
			"UPDATE work_interactions SET status='expired', expired_at=$2, resolution_fence=$3, version=version+1 WHERE id=$1",
			[id, new Date().toISOString(), crypto.randomUUID()],
		);
		const retry = await client().requestReview({
			workItemId: WORK,
			expectedVersion: rereviewed.version,
		});
		expect(retry.outbound.interactionId).not.toBe(id);
		expect(retry.outbound.stageExpiresAt).toBe(staged.outbound.stageExpiresAt);
		expect(retry.outbound.draft.recipient).toBe("mara@example.test");
		expect(retry.outbound.review).toBeNull();
		expect(queue).toHaveBeenCalledTimes(3);
		await expect(
			client().act({ ...approveSend, expectedVersion: retry.version }),
		).rejects.toThrow(/exact draft/);
		expect(gmail.send).not.toHaveBeenCalled();
	});
	it("stages email on an owner card without creating a Work blocker or contacting Gmail", async () => {
		const { client, engine, queue } = await fixture();
		await engine.query(
			"UPDATE work_items SET metadata='{}', disposition='accepted', dispatch_state='ready' WHERE id=$1",
			[WORK],
		);
		await client().configure({
			routes: [{ channel: "email", reviewerTediId: REVIEWER }],
			gmailProviderId: "fictional-gmail",
			emailDraftTtlMinutes: 45,
		});
		const startedAt = Date.now();
		const result = await client().submit({
			...pending,
			ownerUserId: "rosa",
			draft: state.draft,
		});
		const expiry = result.outbound.stageExpiresAt!;
		expect(Date.parse(expiry)).toBeGreaterThanOrEqual(startedAt + 45 * 60_000);
		expect(Date.parse(expiry)).toBeLessThanOrEqual(Date.now() + 45 * 60_000);
		expect(result.outbound.status).toBe("reviewing");
		expect(queue).toHaveBeenCalledOnce();
		expect(gmail.credential).not.toHaveBeenCalled();
		const [card] = (
			await engine.query<{
				target_id: string;
				status: string;
				expires_at: Date | string;
			}>(
				"SELECT target_id, status, expires_at FROM work_interactions WHERE id=$1",
				[result.outbound.interactionId],
			)
		).rows;
		expect(card).toMatchObject({ target_id: "rosa", status: "open" });
		expect(new Date(card!.expires_at).toISOString()).toBe(expiry);
		expect(
			(
				await engine.query(
					"SELECT disposition, dispatch_state, metadata->'runBlock' AS run_block FROM work_items WHERE id=$1",
					[WORK],
				)
			).rows[0],
		).toMatchObject({
			disposition: "accepted",
			dispatch_state: "ready",
			run_block: null,
		});
		await expect(
			client("lina").act({
				...pending,
				expectedVersion: result.version,
				action: "reject",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const rejected = await client().act({
			...pending,
			expectedVersion: result.version,
			action: "reject",
		});
		expect(rejected.outbound.status).toBe("rejected");
		await expect(
			client().act({ ...approveSend, expectedVersion: rejected.version }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(gmail.send).not.toHaveBeenCalled();
	});

	it("blocks expired staging and uses current Gmail consent at approval", async () => {
		const expired = await fixture({
			stageExpiresAt: "2000-01-01T00:00:00.000Z",
		});
		await expect(expired.client().act(approveSend)).rejects.toThrow(/expired/);
		expect(gmail.credential).not.toHaveBeenCalled();

		const staged = await fixture({
			stageExpiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		gmail.credential.mockRejectedValueOnce(
			new Error("Gmail compose consent is required"),
		);
		await expect(staged.client().act(approveSend)).rejects.toThrow(/consent/);
		expect(
			(await staged.client().get({ workItemId: WORK })).outbound.status,
		).toBe("waiting_on_you");
		expect(gmail.send).not.toHaveBeenCalled();
	});

	it("retains a provider receipt if the approval card expires during delivery", async () => {
		const expiry = Date.now() + 60_000;
		const { client } = await fixture({
			stageExpiresAt: new Date(expiry).toISOString(),
		});
		gmail.send.mockImplementationOnce(async () => {
			vi.setSystemTime(expiry + 1);
			return "sent-before-finalization";
		});
		const result = await client()
			.act(approveSend)
			.finally(() => vi.useRealTimers());
		expect(result.outbound).toMatchObject({
			status: "sent",
			providerReceipt: "sent-before-finalization",
		});
		await expect(
			client().act({ ...approveSend, expectedVersion: result.version }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(gmail.send).toHaveBeenCalledOnce();
	});
	it("audits reviewer policy changes with the actor and old and new routes", async () => {
		const { client, engine } = await fixture();
		const routes = [{ channel: "email", reviewerTediId: OTHER_REVIEWER }];
		await client().configure({ routes, reviewTimeoutMinutes: 30 });
		const { rows } = await engine.query<Record<string, unknown>>(
			"SELECT actor_id,actor_type,action,resource_type,resource_id,metadata FROM audit_events",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			actor_id: "rosa",
			actor_type: "user",
			action: "outbound.policy.updated",
			resource_type: "organization",
			resource_id: ORG,
		});
		expect(rows[0]!.metadata).toMatchObject({
			before: {
				routes: [{ channel: "email", reviewerTediId: REVIEWER }],
				reviewTimeoutMinutes: null,
			},
			after: { routes, reviewTimeoutMinutes: 30 },
		});
	});
	it("keeps timed-out drafts unapproved and accepts a verdict only from the configured reviewer", async () => {
		const { client } = await fixture({
			review: null,
			reviewTimedOutAt: "2026-10-18T10:00:00.000Z",
		});
		await expect(client().act(approveSend)).rejects.toThrow(/exact draft/);
		expect(gmail.send).not.toHaveBeenCalled();
		const verdict = {
			...pending,
			review: {
				draftRevision: 1,
				verdict: "ready" as const,
				notes: "Ready",
				voice: "Checked",
				grounding: "Sources checked",
				risks: "No new promises",
			},
		};
		await expect(
			client(OTHER_REVIEWER, ORG, true).review(verdict),
		).rejects.toThrow(/configured independent reviewer/);
		const reviewed = await client(REVIEWER, ORG, true).review(verdict);
		expect(reviewed.outbound.review?.verdict).toBe("ready");
		expect(reviewed.outbound.status).toBe("waiting_on_you");
		expect(reviewed.outbound.reviewTimedOutAt).toBeUndefined();
	});
	it("starts a fresh review clock when retrying a timed-out review", async () => {
		const { client } = await fixture({
			review: null,
			reviewTimedOutAt: "2026-10-18T10:00:00.000Z",
			reviewRequestedAt: "2026-10-17T10:00:00.000Z",
		});
		const retry = await client().requestReview(pending);
		expect(retry.outbound.status).toBe("reviewing");
		expect(retry.outbound.reviewTimedOutAt).toBeUndefined();
		expect(Date.parse(retry.outbound.reviewRequestedAt!)).toBeGreaterThan(
			Date.parse("2026-10-18T10:00:00.000Z"),
		);
	});
	it("carries bounded, attributed new source observations into a fresh review", async () => {
		const { engine, client, queue } = await fixture();
		const insert = (
			id: string,
			orgId: string,
			workItemId: string,
			body: string,
			createdAt: string,
		) =>
			engine.query(
				"INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES($1,$2,$3,'external_agent','fictional-source-lane',$4,$5)",
				[id, orgId, workItemId, body, createdAt],
			);
		for (let n = 0; n < 6; n++)
			await insert(
				`observation-${n}`,
				ORG,
				WORK,
				`Old observation ${n}`,
				`2026-10-17T10:00:0${n}.000Z`,
			);
		await insert(
			"new-source",
			ORG,
			WORK,
			"Original invitation verified. " + "q".repeat(4500),
			"2026-10-17T10:00:06.000Z",
		);
		await seedUnchecked(
			engine,
			`INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES
				('foreign','other-org','${WORK}','external_agent','fictional-source-lane','Foreign source secret','2026-10-17T11:00:00.000Z'),
				('other-work','${ORG}','other-work','external_agent','fictional-source-lane','Other Work source secret','2026-10-17T11:00:00.000Z')`,
		);
		const refreshed = await client().requestReview(pending);
		const content = queue.mock.calls[0]?.[0].content;
		expect(content).toContain("Original invitation verified.");
		expect(content).toContain("fictional-source-lane");
		expect(content).not.toContain("q".repeat(4001));
		expect(content).not.toContain("Old observation 0");
		expect(content).not.toContain("Foreign source secret");
		expect(content).not.toContain("Other Work source secret");
		expect(refreshed.outbound.draft).toEqual(state.draft);
		await expect(
			client().act({ ...approveSend, expectedVersion: refreshed.version }),
		).rejects.toThrow(/exact draft/);
		expect(gmail.send).not.toHaveBeenCalled();
	});
	it("lets only an authorized caller retry a failed review dispatch with a fresh execution and conversation", async () => {
		const { client, queue } = await fixture({
			status: "reviewing",
			review: null,
		});
		await expect(client("lina").requestReview(pending)).rejects.toThrow(
			/author, owner or reviewer/,
		);
		expect(queue).not.toHaveBeenCalled();
		queue.mockRejectedValueOnce(new Error("Temporary queue failure"));
		await expect(client().requestReview(pending)).rejects.toThrow(
			/Temporary queue failure/,
		);
		await expect(client().requestReview(pending)).rejects.toThrow(
			/current pending draft/,
		);
		const saved = await client().get({ workItemId: WORK });
		const retried = await client().requestReview({
			...pending,
			expectedVersion: saved.version,
		});
		expect(retried.outbound.draft).toEqual(state.draft);
		const [[failed], [retry]] = queue.mock.calls;
		expect(queue).toHaveBeenCalledTimes(2);
		expect(retry.idempotencyKey).not.toBe(failed.idempotencyKey);
		expect(retry.conversationId).not.toBe(failed.conversationId);
	});
	it("hides a draft from another organization", async () => {
		const { client } = await fixture();
		await expect(
			client("rosa", OTHER_ORG).get({ workItemId: WORK }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("accepts only the addressed human and never sends on manual approval", async () => {
		const { client, engine } = await fixture();
		const approveManual = { ...pending, action: "approve_manual" } as const;
		await expect(client("lina").act(approveManual)).rejects.toThrow(
			/another person/,
		);
		await expect(client(REVIEWER, ORG, true).act(approveSend)).rejects.toThrow(
			/human/,
		);
		const result = await client().act(approveManual);
		expect(result.outbound.status).toBe("approved_manual");
		expect(gmail.send).not.toHaveBeenCalled();
		expect(
			(
				await engine.query<{ kind: string }>(
					"SELECT event_kind AS kind FROM learning_interaction_events",
				)
			).rows[0]?.kind,
		).toBe("accepted");
		expect((await client().profile({})).approvals).toHaveLength(1);
	});
	it("lets the owner reject after the reviewer retired but not request feedback", async () => {
		const { client, engine, queue } = await fixture();
		await engine.query("UPDATE tedis SET retired_at=$1 WHERE id=$2", [
			"2026-10-18T10:00:00Z",
			REVIEWER,
		]);
		await expect(
			client().act({ ...pending, action: "feedback", feedback: "Shorter" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const rejected = await client().act({ ...pending, action: "reject" });
		expect(rejected.outbound.status).toBe("rejected");
		expect(queue).not.toHaveBeenCalled();
	});
	it("sends the exact independently reviewed email from its author only when the addressed owner approves", async () => {
		const { client, sendMail } = await fixture({
			author: { type: "tedi", id: OTHER_REVIEWER },
			status: "reviewing",
			review: null,
		});
		const approve = {
			...pending,
			action: "approve_send",
			sender: "author_inbox",
		} as const;
		await expect(client().act(approve)).rejects.toThrow(/exact draft/);
		const verdict = {
			...pending,
			review: {
				draftRevision: 1,
				verdict: "ready" as const,
				notes: "Ready",
				voice: "Checked",
				grounding: "Checked",
				risks: "Checked",
			},
		};
		await expect(
			client(OTHER_REVIEWER, ORG, true).review(verdict),
		).rejects.toThrow(/independent reviewer/);
		const reviewed = await client(REVIEWER, ORG, true).review(verdict);
		const current = { ...approve, expectedVersion: reviewed.version };
		await expect(client("lina").act(current)).rejects.toThrow(/another person/);
		await expect(client().act({ ...current, body: "Changed" })).rejects.toThrow(
			/exact draft/,
		);
		expect(sendMail).not.toHaveBeenCalled();
		const sent = await client().act(current);
		expect(sent.outbound).toMatchObject({
			status: "sent",
			sender: "author_inbox",
			providerReceipt: "author-mail-receipt",
		});
		expect(sendMail).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				from: expect.objectContaining({ email: "other-reviewer@tedix.tech" }),
				to: [state.draft.recipient],
				subject: state.draft.subject,
				text: state.draft.body,
			}),
		);
		expect(gmail.credential).not.toHaveBeenCalled();
	});
	it("locks an unknown author-inbox send even if the owner then selects Gmail", async () => {
		const { client, sendMail } = await fixture({
			author: { type: "tedi", id: OTHER_REVIEWER },
		});
		sendMail.mockRejectedValueOnce(new Error("Delivery timed out"));
		const result = await client().act({
			...pending,
			action: "approve_send",
			sender: "author_inbox",
		});
		expect(result.outbound.status).toBe("send_unknown");
		await expect(
			client().act({ ...approveSend, expectedVersion: result.version }),
		).rejects.toThrow(/changed/);
		expect(sendMail).toHaveBeenCalledOnce();
		expect(gmail.send).not.toHaveBeenCalled();
	});
	it("records the Gmail receipt and rejects a repeat approval", async () => {
		const { client } = await fixture();
		const result = await client().act(approveSend);
		expect(result.outbound).toMatchObject({
			status: "sent",
			providerReceipt: "sent-fictional-message",
		});
		await expect(client().act(approveSend)).rejects.toThrow(/changed/);
		expect(gmail.send).toHaveBeenCalledTimes(1);
	});
	it("keeps uncertain sends locked for reconciliation", async () => {
		const { client } = await fixture();
		gmail.send.mockRejectedValueOnce(
			new Error("timeout after provider accepted"),
		);
		const result = await client().act(approveSend);
		expect(result.outbound.status).toBe("send_unknown");
		await expect(
			client().act({ ...approveSend, expectedVersion: result.version }),
		).rejects.toThrow(/changed/);
		expect(gmail.send).toHaveBeenCalledTimes(1);
	});
	it("reopens the approval when Gmail fails before sending", async () => {
		const { OutboundGmailNotSentError } =
			await import("../../services/outbound-gmail");
		const { client } = await fixture();
		gmail.send.mockRejectedValueOnce(
			new OutboundGmailNotSentError("Reconnect this Gmail account"),
		);
		await expect(client().act(approveSend)).rejects.toThrow(
			/Reconnect this Gmail account/,
		);
		const reopened = await client().get({ workItemId: WORK });
		expect(reopened.outbound.status).toBe("waiting_on_you");
		const retried = await client().act({
			...approveSend,
			expectedVersion: reopened.version,
		});
		expect(retried.outbound.status).toBe("sent");
	});
	it("invalidates review on edit and restores saved text only as a fresh revision", async () => {
		const { engine, client, queue } = await fixture();
		const edited = await client().act({
			...pending,
			action: "edit",
			body: "A revised email for Lina.",
		});
		expect(edited.outbound.styleBefore).toBe(state.draft.body);
		expect(queue).toHaveBeenCalledWith(
			expect.objectContaining({ tediId: REVIEWER, source: "outbound-review" }),
		);
		await expect(
			client().act({
				...pending,
				expectedVersion: edited.version,
				action: "approve_manual",
			}),
		).rejects.toThrow(/exact draft/);
		const restored = await client().act({
			workItemId: WORK,
			expectedVersion: edited.version,
			action: "edit",
			body: state.draft.body,
			restoreRevision: 1,
		});
		expect(restored.outbound).toMatchObject({
			status: "reviewing",
			review: null,
			draftRevision: state.draftRevision + 2,
			draft: { body: state.draft.body },
		});
		expect(
			(
				await engine.query<{ cause: string }>(
					"SELECT cause FROM work_interaction_card_revisions ORDER BY revision DESC LIMIT 1",
				)
			).rows[0]?.cause,
		).toBe("restore");
	});
});

it("shows only the current person's Deck learning without requiring Outbound approvals", async () => {
	const { engine, client } = await fixture();
	await engine.query(
		"UPDATE organizations SET metadata=jsonb_set(metadata, '{decisionLearning}', $1::jsonb) WHERE id=$2",
		[JSON.stringify({ enabled: true }), ORG],
	);
	for (const person of ["rosa", "lina"])
		await engine.query(
			"INSERT INTO learning_interaction_events(id,organization_id,actor_type,actor_id,client_event_id,event_kind,scope_kind,scope_id,surface,occurred_at,metadata,created_at) VALUES($1,$2,'user',$3,$4,'accepted','personal',$5,'decision_deck',$6,$7,$6)",
			[
				`deck-${person}`,
				ORG,
				`${person}-sub`,
				`deck-${person}`,
				`${person}-sub`,
				new Date().toISOString(),
				JSON.stringify({
					decisionChoice: "approve",
					decisionClass: "outbound",
				}),
			],
		);
	const profile = await client().profile({});
	expect(profile.approvals).toEqual([]);
	expect(profile.decisionCount).toBe(1);
	expect((await client("lina").profile({})).decisionCount).toBe(1);
});

it("imports sent mail into only the requesting person's private profile", async () => {
	const { client } = await fixture();
	const request = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () => Response.json({ messages: [] }));
	request
		.mockResolvedValueOnce(
			Response.json({ messages: [{ id: "fictional-mail" }] }),
		)
		.mockResolvedValueOnce(
			Response.json({
				payload: {
					mimeType: "text/plain",
					body: { data: btoa("Hi Lina, thanks!\n\nRosa") },
				},
			}),
		);
	try {
		expect(
			await client().importSentStyle({ connectionInstanceId: ACCOUNT }),
		).toEqual({ imported: 1 });
		expect(gmail.credential).toHaveBeenLastCalledWith(
			expect.anything(),
			"fictional-gmail",
			ACCOUNT,
			"read",
		);
		const profile = await client().profile({});
		expect(profile.sentExamples).toBe(1);
		expect(profile.sentStyleHints.length).toBeGreaterThan(0);
		expect(profile.sentStyleHints.join(" ")).not.toContain("Hi Lina");
		expect((await client("lina").profile({})).sentExamples).toBe(0);
	} finally {
		request.mockRestore();
	}
});

it("returns a retryable error when Gmail never answers the sent-style import", async () => {
	const { client } = await fixture();
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockImplementation(() =>
			AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
		);
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(
		(_url, init) =>
			new Promise((_resolve, reject) => {
				const signal = init?.signal;
				if (signal?.aborted) reject(signal.reason);
				else signal?.addEventListener("abort", () => reject(signal.reason));
			}),
	);
	try {
		await expect(
			client().importSentStyle({ connectionInstanceId: ACCOUNT }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	} finally {
		request.mockRestore();
		timeout.mockRestore();
	}
});

it.each([
	[200, 200, "verified", "rosa@example.test"],
	[200, 403, "denied", "rosa@example.test"],
	[503, 503, "unknown", "Gmail account (address unverified)"],
])(
	"reports verified identity and read access without trusting saved labels (%i, %i)",
	async (profileStatus, readStatus, readAccess, label) => {
		const { engine, client } = await fixture();
		for (const user of ["rosa", "lina"])
			await engine.query(
				"INSERT INTO connection_instances(id,owner_user_id,provider_id,label,token_ids,created_at,updated_at) VALUES($1,$2,'fictional-gmail',$3,'[]',$4,$5)",
				[
					user === "rosa" ? ACCOUNT : "other-account",
					`${user}-sub`,
					"stale@example.test",
					new Date().toISOString(),
					new Date().toISOString(),
				],
			);
		const request = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				Response.json(
					{ emailAddress: "rosa@example.test" },
					{ status: profileStatus },
				),
			)
			.mockResolvedValueOnce(
				Response.json({ messages: [{ id: "sent-example" }] }),
			)
			.mockResolvedValueOnce(
				Response.json({ id: "sent-example" }, { status: readStatus }),
			);
		try {
			expect(await client().accounts({})).toEqual([
				{ id: ACCOUNT, label, readAccess },
			]);
			expect(request).toHaveBeenCalledTimes(3);
			expect(gmail.credential).toHaveBeenLastCalledWith(
				expect.anything(),
				"fictional-gmail",
				ACCOUNT,
				"read",
			);
		} finally {
			request.mockRestore();
		}
	},
);

it("counts all of this owner's approvals while limiting displayed history to ten", async () => {
	const { engine, client } = await fixture();
	await engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES('foreign-org','Foreign','foreign-org')",
	);
	await engine.query(
		"INSERT INTO organization_members(id,organization_id,user_id,email,status,role) VALUES('member-foreign','foreign-org','rosa','rosa@example.test','active','owner')",
	);
	for (let index = 0; index < 14; index++) {
		const responder = index === 13 ? "lina" : "rosa";
		await engine.query(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES($1,$2,$3,'question','Review reply','Draft','user',$4,'user',$5,$6)",
			[
				`approval-request-${index}`,
				ORG,
				WORK,
				responder,
				responder,
				"2026-10-17T10:00:00Z",
			],
		);
		await engine.query(
			"INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,metadata,responded_at) VALUES($1,$2,$3,2,$4,'user',$5,'Approved','answer',$6,$7)",
			[
				`approval-${index}`,
				ORG,
				`approval-request-${index}`,
				`fence-${index}`,
				responder,
				JSON.stringify({
					schema: "tedix.outbound.v1",
					action: index === 12 ? "feedback" : "approve_manual",
				}),
				new Date().toISOString(),
			],
		);
	}
	// Rosa's approval in another organization, on a Work item that is not its own.
	await seedUnchecked(
		engine,
		`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES('approval-request-14','foreign-org','${WORK}','question','Review reply','Draft','user','rosa','user','rosa','2026-10-17T10:00:00Z');
		INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,metadata,responded_at) VALUES('approval-14','foreign-org','approval-request-14',2,'fence-14','user','rosa','Approved','answer','{"schema":"tedix.outbound.v1","action":"approve_manual"}','${new Date().toISOString()}')`,
	);
	const profile = await client().profile({});
	expect(profile.approvals).toHaveLength(10);
	expect(profile.approvalCount).toBe(12);
	expect((await client("lina").profile({})).approvalCount).toBe(1);
});

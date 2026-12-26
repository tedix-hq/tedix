import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { cancelWorkInteraction } from "./interaction-transitions";
import { respondToWorkInteraction } from "./interaction-responses";
import type { OutboundState } from "@tedix/api-contract/schemas/outbound";
import {
	listOutbound,
	saveOutbound,
	outboundApprovalHistory,
	sweepStuckOutboundReviews,
} from "./outbound";
import { outboundInteractionOverlays } from "./outbound-overlays";
import {
	insertReplyDraft,
	recordAutoReplyDelivery,
} from "./reply-draft-writes";
import { getOutboundPolicy, putOutboundPolicy } from "./outbound-policy";

const WORK = "11111111-1111-4111-8111-111111111111";
const REVIEWER = "22222222-2222-4222-8222-222222222222";
const QUESTION = "33333333-3333-4333-8333-333333333333";
const NOW = "2026-10-17T10:00:00.000Z";
const OVERDUE = "2026-10-18T10:30:00.000Z";
const OWNER = { type: "user", id: "rosa" } as const;
const state: OutboundState = {
	schema: "tedix.outbound.v1",
	draft: {
		channel: "email",
		topic: "partners",
		recipient: "lina@example.test",
		subject: "Our conversation",
		body: "Hi Lina,\nThanks for the conversation.\nRosa",
		reasoning: "Follow up on the fictional meeting.",
		sources: [
			{ uri: "work://fictional-meeting", fact: "Lina asked for a summary." },
		],
		risks: [],
	},
	draftRevision: 1,
	author: OWNER,
	ownerUserId: "rosa",
	reviewerTediId: REVIEWER,
	interactionId: QUESTION,
	status: "reviewing",
	review: null,
};
const submission = {
	orgId: "org",
	workItemId: WORK,
	expectedVersion: 1,
	state,
	actor: OWNER,
	action: "submitted",
	now: NOW,
};
const approval = {
	...submission,
	state: { ...state, status: "approved_manual" as const },
	action: "approve_manual",
	response: {
		body: state.draft.body,
		before: "Dear Lina, regarding our aforementioned discussion…",
		resolves: true,
	},
};

async function fixture(
	kind: "question" | "input" = "question",
	expiresAt: string | null = null,
	metadata: {
		schema?: string;
		triage?: { status: string; urgency: string };
	} = {},
) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Harbor','harbor'),('foreign','Other','other');
		INSERT INTO users(id,email) VALUES('rosa','rosa@example.test');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status,role) VALUES('membership','org','rosa','rosa','rosa@example.test','active','owner');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${REVIEWER}','org','Partnership reviewer','partnership-reviewer','active');
		INSERT INTO work_items(id,org_id,title,work_class,purpose_exception_expires_at,admission_spec_revision,created_at,metadata) VALUES('${WORK}','org','Reply to Lina','hygiene','2027-01-01T00:00:00.000Z','fictional-revision','${NOW}','{"keep":"original"}');
		INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata) VALUES('${QUESTION}','org','${WORK}','${kind}','Review reply','Draft','user','rosa','user','rosa','${NOW}',${expiresAt ? `'${expiresAt}'` : "NULL"},'${JSON.stringify(metadata)}');
	`);
	const read = async (query: string, params: unknown[] = []) =>
		(await engine.query(query, params)).rows[0];
	return { db, engine, read };
}

describe("outbound Work on migrated Postgres", () => {
	it("refuses an automatic reply on a canonical outbound request before writing a response or delivery", async () => {
		const { db, read } = await fixture("question", null, {
			schema: "tedix.decision-capture.v1",
			triage: { status: "ok", urgency: "later" },
		});
		await saveOutbound(db, submission);
		await insertReplyDraft(db, {
			id: "auto-draft",
			orgId: "org",
			interactionId: QUESTION,
			drafterId: REVIEWER,
			body: "Do not send",
			rationale: "Fictional recommendation",
			delivery: "auto",
			now: NOW,
		});
		await expect(
			recordAutoReplyDelivery(db, {
				orgId: "org",
				interactionId: QUESTION,
				draftId: "auto-draft",
				actor: OWNER,
				via: "hook",
				responseId: "auto-response",
				now: NOW,
			}),
		).rejects.toThrow("Outbound card");
		expect(
			await read("SELECT status,version FROM work_interactions WHERE id=$1", [
				QUESTION,
			]),
		).toMatchObject({ status: "open", version: 1 });
		expect(
			(await listOutbound(db, "org", undefined, 10))[0]?.outbound.status,
		).toBe("reviewing");
		expect(
			await read("SELECT count(*)::int AS n FROM work_interaction_responses"),
		).toEqual({ n: 0 });
		expect(
			await read("SELECT count(*)::int AS n FROM work_interaction_deliveries"),
		).toEqual({ n: 0 });
	});
	it("refuses generic answers rather than resolving only the outbound request", async () => {
		const { db, read } = await fixture();
		await saveOutbound(db, submission);
		await expect(
			respondToWorkInteraction(db, {
				id: "plain-answer",
				orgId: "org",
				interactionId: QUESTION,
				expectedVersion: 1,
				responder: OWNER,
				responseKind: "answer",
				body: "Reject",
				resolvesRequest: true,
				metadata: { decisionChoice: "reject" },
				now: NOW,
			}),
		).rejects.toThrow("Outbound card");
		expect(
			await read("SELECT status,version FROM work_interactions WHERE id=$1", [
				QUESTION,
			]),
		).toMatchObject({ status: "open", version: 1 });
		expect(
			(await listOutbound(db, "org", undefined, 10))[0]?.outbound.status,
		).toBe("reviewing");
	});
	it("fences rejection on both versions and changes nothing after a concurrent answer", async () => {
		const { db, engine, read } = await fixture();
		await saveOutbound(db, submission);
		const batch = db.batch.bind(db);
		vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
			// A competing non-resolving reply must have the receipt required by
			// the real Postgres transition guard, not a naked version update.
			await engine.exec(`
					INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,response_kind,body,resolves_request,responded_at,metadata)
					VALUES('competing-reply','org','${QUESTION}',2,'competing-fence','user','rosa','answer','Still reviewing',false,'${NOW}','{}');

				`);
			return batch(statements);
		});
		expect(
			await saveOutbound(db, {
				...submission,
				expectedVersion: 2,
				expectedRequestVersion: 1,
				state: { ...state, status: "rejected" },
				action: "reject",
				response: {
					body: state.draft.body,
					before: state.draft.body,
					resolves: true,
				},
			}),
		).toBe(false);
		expect(
			(await listOutbound(db, "org", undefined, 10))[0]?.outbound.status,
		).toBe("reviewing");
		expect(await read("SELECT id FROM work_interaction_responses")).toEqual({
			id: "competing-reply",
		});
		expect(
			await read("SELECT count(*)::int AS n FROM work_interaction_responses"),
		).toEqual({ n: 1 });
		expect(
			await read("SELECT status FROM work_interactions WHERE id=$1", [
				QUESTION,
			]),
		).toEqual({ status: "open" });
	});
	it("does not overwrite a verdict that arrives between candidate selection and the timeout CAS", async () => {
		const { read, db, engine } = await fixture();
		await saveOutbound(db, submission);
		const batch = db.batch.bind(db);
		vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
			await engine.query(
				"UPDATE work_items SET version=version+1,metadata=jsonb_set(metadata,'{outbound,status}',to_jsonb('waiting_on_you'::text)) WHERE id=$1",
				[WORK],
			);
			return batch(statements);
		});
		expect(
			await sweepStuckOutboundReviews(db, {
				now: OVERDUE,
				limit: 1,
			}),
		).toEqual({ outboundReviewCandidates: 1, outboundReviewsTimedOut: 0 });
		expect(
			(
				await read(
					"SELECT count(*)::int AS n FROM work_events WHERE (payload->>'action')='review_timed_out'",
				)
			)?.n,
		).toBe(0);
	});
	it("times out legacy reviews exactly once, preserving the draft and open owner card", async () => {
		const { read, db } = await fixture();
		await saveOutbound(db, submission);
		expect(
			await sweepStuckOutboundReviews(db, {
				now: "2026-10-17T10:29:59.000Z",
				limit: 10,
			}),
		).toMatchObject({ outboundReviewsTimedOut: 0 });
		expect(
			await sweepStuckOutboundReviews(db, {
				now: "2026-10-17T10:30:00.000Z",
				limit: 10,
				scope: {
					orgId: "org",
					ids: [WORK, ...Array.from({ length: 150 }, (_, i) => `absent-${i}`)],
				},
			}),
		).toMatchObject({ outboundReviewsTimedOut: 1 });
		const overlay = (
			await outboundInteractionOverlays(db, "org", [QUESTION])
		).at(0)!;
		expect(overlay.record.outbound).toMatchObject({
			draft: state.draft,
			status: "waiting_on_you",
			review: null,
			reviewTimedOutAt: "2026-10-17T10:30:00.000Z",
		});
		expect(
			await read(
				"SELECT status, target_id, prompt FROM work_interactions WHERE id=$1",
				[QUESTION],
			),
		).toMatchObject({ status: "open", target_id: "rosa", prompt: "Draft" });
		expect(await outboundApprovalHistory(db, "org", "rosa")).toEqual([]);
		expect(
			await sweepStuckOutboundReviews(db, { now: OVERDUE, limit: 10 }),
		).toMatchObject({ outboundReviewsTimedOut: 0 });
		expect(
			await read(
				"SELECT count(*)::int AS n FROM work_events WHERE (payload->>'action')='review_timed_out'",
			),
		).toEqual({ n: 1 });
	});
	it("uses the review clock and tenant timeout instead of unrelated Work updates", async () => {
		const { db, engine } = await fixture();
		await putOutboundPolicy(db, "org", {
			routes: [],
			reviewTimeoutMinutes: 60,
		});
		await saveOutbound(db, {
			...submission,
			state: { ...state, status: "feedback", reviewRequestedAt: NOW },
			action: "feedback",
		});
		await engine.query(
			"UPDATE work_items SET updated_at='2026-10-17T10:59:59.000Z' WHERE id=$1",
			[WORK],
		);
		expect(
			await sweepStuckOutboundReviews(db, {
				now: "2026-10-17T10:59:59.000Z",
				limit: 10,
			}),
		).toMatchObject({ outboundReviewsTimedOut: 0 });
		expect(
			await sweepStuckOutboundReviews(db, {
				now: "2026-10-17T11:00:00.000Z",
				limit: 10,
			}),
		).toMatchObject({ outboundReviewsTimedOut: 1 });
	});
	it.each(["cancelled", "expired", "foreign-owner", "terminal-work"])(
		"skips timed-out reviews for %s cards",
		async (reason) => {
			const { db, engine } = await fixture(
				"question",
				reason === "expired" ? "2026-10-17T10:01:00.000Z" : null,
			);
			expect(await saveOutbound(db, submission)).toBe(true);
			if (reason === "foreign-owner")
				await engine.query(
					"UPDATE work_items SET metadata=jsonb_set(metadata,'{outbound,ownerUserId}',to_jsonb('another-owner'::text)) WHERE id=$1",
					[WORK],
				);
			if (reason === "terminal-work")
				await engine.query(
					"UPDATE work_items SET disposition='completed' WHERE id=$1",
					[WORK],
				);
			if (reason === "cancelled")
				await cancelWorkInteraction(db, {
					orgId: "org",
					interactionId: QUESTION,
					expectedVersion: 1,
					actor: OWNER,
					now: NOW,
				});
			expect(
				await sweepStuckOutboundReviews(db, { now: OVERDUE, limit: 1 }),
			).toMatchObject({ outboundReviewsTimedOut: 0 });
		},
	);
	it("creates one card atomically and exposes its overlay without rewriting the request", async () => {
		const { read, db } = await fixture();
		const interactionId = "44444444-4444-4444-8444-444444444444";
		const params = {
			...submission,
			state: { ...state, interactionId },
			createInteraction: true,
		};
		expect(await saveOutbound(db, params)).toBe(true);
		expect(
			await saveOutbound(db, {
				...params,
				state: {
					...params.state,
					interactionId: "55555555-5555-4555-8555-555555555555",
				},
			}),
		).toBe(false);
		expect(
			(await read("SELECT count(*)::int AS n FROM work_interactions"))?.n,
		).toBe(2);
		expect(
			await outboundInteractionOverlays(db, "org", [QUESTION, interactionId]),
		).toMatchObject([
			{
				interactionId,
				workItemId: WORK,
				status: "reviewing",
				record: {
					version: 2,
				},
			},
		]);
		expect(
			await outboundInteractionOverlays(db, "foreign", [interactionId]),
		).toEqual([]);
		expect(
			(
				await read("SELECT prompt FROM work_interactions WHERE id=$1", [
					QUESTION,
				])
			)?.prompt,
		).toBe("Draft");
	});
	it("keeps policy tenant scoped and preserves other Work metadata", async () => {
		const { read, db } = await fixture();
		await putOutboundPolicy(db, "org", {
			routes: [{ channel: "email", reviewerTediId: REVIEWER }],
		});
		expect((await getOutboundPolicy(db, "foreign")).routes).toEqual([]);
		expect(
			(await getOutboundPolicy(db, "org")).routes.at(0)!.reviewerTediId,
		).toBe(REVIEWER);
		await saveOutbound(db, submission);
		expect(await listOutbound(db, "foreign", undefined, 10)).toEqual([]);
		expect(await listOutbound(db, "org", undefined, 10)).toMatchObject([
			{ workItemId: WORK },
		]);
		expect(
			(await read("SELECT metadata FROM work_items WHERE id=$1", [WORK]))
				?.metadata,
		).toMatchObject({
			keep: "original",
		});
	});
	it("a stale CAS changes neither the Interaction nor the approval ledger", async () => {
		const { read, db } = await fixture();
		expect(await saveOutbound(db, submission)).toBe(true);
		const before = await read("SELECT * FROM work_interactions WHERE id=$1", [
			QUESTION,
		]);
		expect(await saveOutbound(db, approval)).toBe(false);
		expect(
			await read("SELECT * FROM work_interactions WHERE id=$1", [QUESTION]),
		).toEqual(before);
		expect(await outboundApprovalHistory(db, "org", "rosa")).toEqual([]);
		expect((await read("SELECT count(*)::int AS n FROM work_events"))?.n).toBe(
			1,
		);
	});
	it("resolves an input card and keeps exact approval edits private to its owner", async () => {
		const { read, db } = await fixture("input");
		expect(await saveOutbound(db, approval)).toBe(true);
		expect(await outboundApprovalHistory(db, "org", "rosa")).toMatchObject([
			{
				metadata: {
					before: approval.response.before,
					after: approval.response.body,
				},
			},
		]);
		expect(
			await read("SELECT status FROM work_interactions WHERE id=$1", [
				QUESTION,
			]),
		).toEqual({ status: "resolved" });
		expect(await outboundApprovalHistory(db, "foreign", "rosa")).toEqual([]);
		expect(await outboundApprovalHistory(db, "org", "someone-else")).toEqual(
			[],
		);
	});
});

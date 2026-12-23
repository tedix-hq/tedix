import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { OutboundState } from "@tedix/api-contract/schemas/outbound";
import type { DbClient } from "../../client";
import { createMigratedStore } from "../../test/migrated-stores";
import { saveDecisionCardPresentation } from "./card-presentation";
import { appendCardRevision, listCardRevisions } from "./card-revisions";
import {
	listOutbound,
	outboundApprovalHistory,
	saveOutbound,
	sweepStuckOutboundReviews,
} from "./outbound";
import { outboundInteractionOverlays } from "./outbound-overlays";
import { putOutboundPolicy } from "./outbound-policy";
import {
	countConsecutiveAutoReplies,
	getPreviousSessionDraftTurnType,
} from "./reply-draft-reads";
import {
	getReplyDraftAcceptance,
	getReplyDraftLeaderboard,
} from "./reply-draft-outcomes";
import {
	insertReplyDraft,
	recordAutoReplyDelivery,
} from "./reply-draft-writes";

const NOW = "2026-10-17T10:00:00.000Z";
const LATER = "2026-10-17T10:05:00.000Z";
const WORK = "11111111-1111-4111-8111-111111111111";
const QUESTION = "33333333-3333-4333-8333-333333333333";
const REVIEWER = "22222222-2222-4222-8222-222222222222";
const OWNER = { type: "user", id: "rosa" } as const;
const QUIET = JSON.stringify({
	schema: "tedix.decision-capture.v1",
	sessionId: "session",
	repository: "repo",
	triage: { status: "ok", urgency: "later", labels: {}, urgentLabels: [] },
});
const state: OutboundState = {
	schema: "tedix.outbound.v1",
	draft: {
		channel: "email",
		topic: "partners",
		recipient: "lina@example.test",
		subject: "Our conversation",
		body: "Hi Lina,\nThanks.\nRosa",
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

// Outbound, card copy and reply-draft queries run on both core stores, with
// the migrated triggers in place.
for (const store of ["d1", "postgres"] as const)
	describe(`outbound and card queries ${store}`, () => {
		let db: DbClient;
		let close: () => unknown;
		beforeAll(async () => {
			const fixture = await createMigratedStore(store);
			({ db, close } = fixture);
			const seed = `
				INSERT INTO organizations(id,name,slug) VALUES('org','Harbor','harbor');
				INSERT INTO users(id,email) VALUES('rosa','rosa@example.test');
				INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status,role)
				VALUES('membership','org','rosa','rosa','rosa@example.test','active','owner');
				INSERT INTO tedis(id,organization_id,name,slug,status)
				VALUES('${REVIEWER}','org','Reviewer','reviewer','active'),('drafter','org','Drafter','drafter','active');
				INSERT INTO work_items(id,org_id,title,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
				VALUES('${WORK}','org','Reply to Lina','hygiene','2027-01-01T00:00:00.000Z','fictional-revision','${NOW}');
				INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
				VALUES('card','org','${WORK}','question','Pick','Original','tedi','drafter','user','rosa','${NOW}','{"cardPresentation":{"title":"Old"}}'),
					('q1','org','${WORK}','question','Q1','Ship it?','system','tedix','user','rosa','${NOW}','${QUIET}'),
					('q2','org','${WORK}','question','Q2','Merge it?','system','tedix','user','rosa','${LATER}','${QUIET}');
			`;
			if (fixture.store === "d1") fixture.sqlite.exec(seed);
			else await fixture.engine.exec(seed);
		});
		afterAll(() => close?.());

		it("times out a submitted review and records its manual approval", async () => {
			await putOutboundPolicy(db, "org", {
				routes: [],
				reviewTimeoutMinutes: 45,
			});
			const submission = { orgId: "org", workItemId: WORK, actor: OWNER };
			await saveOutbound(db, {
				...submission,
				expectedVersion: 1,
				state,
				action: "submitted",
				now: NOW,
				createInteraction: true,
			});
			expect(
				await sweepStuckOutboundReviews(db, {
					now: "2026-10-17T10:44:59.000Z",
					limit: 10,
				}),
			).toMatchObject({ outboundReviewsTimedOut: 0 });
			const now = "2026-10-17T10:46:00.000Z";
			await sweepStuckOutboundReviews(db, { now, limit: 10 });
			const [timedOut] = await listOutbound(db, "org", undefined, 10);
			expect(timedOut).toMatchObject({
				workItemId: WORK,
				outbound: {
					status: "waiting_on_you",
					reviewTimedOutAt: now,
					review: null,
				},
			});
			const outbound = timedOut!;
			await saveOutbound(db, {
				...submission,
				expectedVersion: outbound.version,
				state: { ...outbound.outbound, status: "approved_manual" },
				action: "approve_manual",
				now,
				response: {
					body: state.draft.body,
					before: state.draft.body,
					resolves: true,
				},
			});
			expect(
				await outboundInteractionOverlays(db, "org", [QUESTION]),
			).toMatchObject([
				{
					interactionId: QUESTION,
					workItemId: WORK,
					status: "approved_manual",
				},
			]);
			expect(await outboundApprovalHistory(db, "org", "rosa")).toEqual([
				expect.objectContaining({
					body: state.draft.body,
					totalCount: 1,
				}),
			]);
		});

		it("appends card revisions and keeps display copy history", async () => {
			const base = {
				orgId: "org",
				requestId: "card",
				expectedVersion: 1,
			};
			await appendCardRevision(db, {
				...base,
				expectedRevision: 0,
				body: "Original",
				cause: "initial",
				actorType: "tedi",
				actorId: "drafter",
			});
			await appendCardRevision(db, {
				...base,
				expectedRevision: 1,
				body: "Rewritten",
				cause: "human_edit",
				actorType: "user",
				actorId: "rosa",
			});
			expect(
				(await listCardRevisions(db, "org", "card")).map((row) => row.body),
			).toEqual(["Original", "Rewritten"]);
			const [card] = await db.all<{ version: number }>(
				"SELECT version FROM work_interactions WHERE id='card'",
			);
			for (const title of ["Pick one?", "Pick the first?"])
				await saveDecisionCardPresentation(db, {
					...base,
					personId: "rosa",
					expectedVersion: Number(card!.version),
					presentation: {
						version: 2,
						title,
						body: "Choose a reply",
						recommendation: "Use the shorter reply",
					},
				});
			const [face] = await db.all<{ presentation: unknown }>(
				"SELECT presentation FROM work_interaction_card_presentations WHERE interaction_id='card'",
			);
			const stored =
				typeof face!.presentation === "string"
					? JSON.parse(face!.presentation)
					: face!.presentation;
			expect(stored).toMatchObject({
				title: "Pick the first?",
				copyHistory: [{ title: "Old" }, { title: "Pick one?" }],
			});
		});

		it("counts a delivered auto reply in session limits and outcomes", async () => {
			await insertReplyDraft(db, {
				id: "d1",
				orgId: "org",
				interactionId: "q1",
				drafterId: "drafter",
				body: "Yes",
				rationale: "Tests pass",
				turnType: "steer",
				delivery: "auto",
				now: "2026-10-17T10:01:00.000Z",
			});
			await recordAutoReplyDelivery(db, {
				orgId: "org",
				interactionId: "q1",
				draftId: "d1",
				actor: OWNER,
				via: "hook",
				responseId: "auto-response",
				now: "2026-10-17T10:02:00.000Z",
			});
			const session = {
				orgId: "org",
				interactionId: "q2",
				targetUserId: "rosa",
				sessionId: "session",
				createdAt: LATER,
			};
			expect(
				await countConsecutiveAutoReplies(db, { ...session, limit: 5 }),
			).toBe(1);
			expect(await getPreviousSessionDraftTurnType(db, session)).toBe("steer");
			expect(
				await getReplyDraftAcceptance(
					db,
					{ orgId: "org", targetUserId: "rosa" },
					{ minRate: 0.5, minDrafts: 1 },
				),
			).toEqual([
				expect.objectContaining({ turnType: "steer", drafts: 1, autoSent: 1 }),
			]);
			expect(
				await getReplyDraftLeaderboard(db, {
					orgId: "org",
					targetUserId: "rosa",
					since: NOW,
					todaySince: LATER,
				}),
			).toEqual([
				expect.objectContaining({
					tediId: "drafter",
					name: "Drafter",
					week: expect.objectContaining({
						answered: 1,
						autoSent: 1,
						avgReplySeconds: 60,
					}),
					today: expect.objectContaining({
						answered: 0,
						avgReplySeconds: null,
					}),
				}),
			]);
		});
	});

/**
 * Reply drafting (`requestReplyDraft`, `proposeReplyDraft`,
 * `getReplyDraftAcceptance`): the target user of a quiet (`later`, no urgent
 * labels) decision-capture question may ask for a tedi-drafted reply
 * proposal. The first attempt goes to the organization tedi that clearly owns
 * the question's subject (lesson routing's Clef classifier, with a lower threshold), the
 * policy's drafting tedi otherwise; a routed attempt queues a delayed drafter
 * fallback that runs only if no draft landed in time. The request starts one
 * `tedi_turn` per attempt (dispatched
 * directly, the automation queue as fallback) with the board context inlined,
 * so the tedi's only tool call stores its proposal with `proposeReplyDraft`
 * (a failed attempt may be re-requested, bounded), and the
 * server decides its delivery once ({@link decideReplyDraftDelivery}):
 * `review` drafts wait for the user to accept, edit, or replace them (cited in
 * response metadata, which is what acceptance is measured from); `auto`
 * drafts may be sent without review under the policy's `autoSend` guardrails
 * and its Clef `deliveryGate` (`services/reply-draft-gate.ts`).
 * The drafting prompt is the versioned `replyDraft` block of the D1 publication.
 */

import { implement } from "@orpc/server";
import { agentTurnTriageContract } from "@tedix/api-contract/contracts/agent-turn-triage";
import { AGENT_REPLY_STEER_TURN_TYPE } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { getLatestReplyDraft } from "@tedix/db/queries/work-items/reply-draft-reads";
import {
	getReplyDraftAcceptance,
	getReplyDraftLeaderboard,
} from "@tedix/db/queries/work-items/reply-draft-outcomes";
import { insertReplyDraft } from "@tedix/db/queries/work-items/reply-draft-writes";
import { readReplyDraftLevels } from "../../services/reply-draft-career";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { rethrowWorkControlError } from "./work-items/work-item-errors";
import {
	isOffTrack,
	readPolicyStateFor,
	steeringVerdict,
} from "./agent-turn-attention";
import { steeringOf } from "./agent-turn-triage-scoring";
import {
	acknowledgeFyiQuestion,
	activeDraftingTedi,
	isFyiTurn,
	replyDraftQuestionIneligibility,
} from "./reply-draft-eligibility";
import {
	decideReplyDraftDelivery,
	requireInteraction,
} from "./reply-draft-delivery";
import {
	dispatchReplyDraftTurn,
	nextReplyDraftAttempt,
	REPLY_DRAFT_WRITE_SCOPE,
	replyDraftDispatches,
	replyDraftDispatchKey,
} from "./reply-draft-scheduling";
import { buildReplyDraftTurnEvent } from "./reply-draft-turn-event";

const os = implement(agentTurnTriageContract).$context<BaseContext>();
const readOs = os.use(withAuth).use(AUTHZ.messagingRead);

const draftWriteOs = os.use(withAuth).use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Reply drafts are bound to one question: only its target user may request one and only the target's configured drafting tedi may propose one; handlers revalidate the active actor and the DB insert guard rechecks question, org, and tedi",
		},
		REPLY_DRAFT_WRITE_SCOPE,
	),
);

export const requestReplyDraft = draftWriteOs.requestReplyDraft.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		const request = await requireInteraction(context, orgId, input.requestId);
		if (
			actor.type !== "user" ||
			request.targetType !== "user" ||
			request.targetId !== actor.id
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the question's target user may request a reply draft",
			);
		}
		const observedAt = new Date().toISOString();
		const questionReason = replyDraftQuestionIneligibility(request, observedAt);
		if (questionReason) return { status: "ineligible", reason: questionReason };
		const { policy, defaults } = await readPolicyStateFor(
			context,
			actor.id,
			orgId,
		);
		const steer = await steeringVerdict(context, policy, request, defaults);
		// A turn that asks nothing and is on track is acknowledged, not drafted:
		// a drafted "carry on" would wake the session for another empty turn.
		if (
			policy.fyi.autoAcknowledge &&
			steer === "none" &&
			isFyiTurn(policy, request.metadata, defaults)
		) {
			if (await acknowledgeFyiQuestion(context, actor, request, observedAt))
				return { status: "acknowledged" };
			return { status: "ineligible", reason: "not_open" };
		}
		if (!policy.drafting.enabled)
			return { status: "ineligible", reason: "drafting_disabled" };
		const drafter = await activeDraftingTedi(context, policy, orgId);
		if (!drafter) return { status: "ineligible", reason: "no_drafting_tedi" };
		if (steer === "escalate")
			return { status: "ineligible", reason: "steering_repeated" };

		const queue = context.env.AUTOMATION_EVENTS;
		if (!queue) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Automation queue binding is not configured",
			);
		}
		// Only the attempt state is read before answering; the prompt's reads
		// run after the response (see dispatchReplyDraftTurn).
		const [latestDraft, dispatches] = await Promise.all([
			getLatestReplyDraft(context.db, { orgId, interactionId: request.id }),
			replyDraftDispatches(context, request.id),
		]);
		const next = nextReplyDraftAttempt({
			hasDraft: latestDraft !== null,
			dispatchedAt: dispatches.map((row) => row?.createdAt ?? null),
			nowMs: Date.parse(observedAt),
		});
		if (next.action === "pending") return { status: "queued" };
		if (next.action === "exhausted")
			return { status: "ineligible", reason: "attempts_exhausted" };
		const key = replyDraftDispatchKey(request.id, next.attempt);
		const build = () =>
			buildReplyDraftTurnEvent(context, queue, {
				orgId,
				targetUserId: actor.id,
				request,
				observedAt,
				policy,
				defaults,
				steer,
				attempt: next.attempt,
				drafter,
				key,
			});
		await dispatchReplyDraftTurn(context, queue, build);
		return { status: "queued" };
	},
);

export const proposeReplyDraft = draftWriteOs.proposeReplyDraft.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "tedi") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the configured drafting tedi may propose a reply draft",
			);
		}
		const request = await requireInteraction(context, orgId, input.requestId);
		const targetUserId =
			request.targetType === "user" ? request.targetId : null;
		const [{ policy, defaults }, dispatches, existing] = await Promise.all([
			readPolicyStateFor(context, targetUserId, orgId),
			replyDraftDispatches(context, request.id),
			getLatestReplyDraft(context.db, { orgId, interactionId: request.id }),
		]);
		// The configured drafter, or the tedi this question's drafting turn was
		// dispatched to (its owner, chosen at request time).
		const dispatchedToActor = dispatches.some(
			(row) => row?.tediId === actor.id && row.organizationId === orgId,
		);
		if (
			!targetUserId ||
			!policy.drafting.enabled ||
			(policy.drafting.tediId !== actor.id && !dispatchedToActor)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the configured drafting tedi may propose a reply draft",
			);
		}
		const now = new Date().toISOString();
		const reason = replyDraftQuestionIneligibility(request, now);
		if (reason) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				`Question cannot be drafted: ${reason}`,
			);
		}
		// The owner and the timeout fallback may both finish: the first wins.
		if (existing) {
			throw createError(
				ErrorCodes.CONFLICT,
				"This question already has a reply draft",
			);
		}
		// An off-track turn's draft is a steering reply, whatever label it chose.
		const steering = steeringOf(policy, defaults);
		const steered = isOffTrack(steering, request.metadata);
		const { delivery, gate } = await decideReplyDraftDelivery(context, {
			policy,
			defaults,
			reversible: input.reversible,
			body: input.body,
			request,
			targetUserId,
			steering: steered ? steering : null,
		});
		try {
			const draft = await insertReplyDraft(context.db, {
				id: crypto.randomUUID(),
				orgId,
				interactionId: request.id,
				drafterId: actor.id,
				body: input.body,
				rationale: input.rationale,
				turnType: steered
					? AGENT_REPLY_STEER_TURN_TYPE
					: (input.turnType ?? null),
				delivery,
				gate: gate as Record<string, JsonValue> | null,
				now,
			});
			return { draftId: draft.id, delivery: draft.delivery };
		} catch (error) {
			rethrowWorkControlError(error, { invalidPrincipal: "forbidden" });
		}
	},
);

export const getReplyDraftAcceptanceProcedure =
	readOs.getReplyDraftAcceptance.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "user") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Reply-draft acceptance belongs to a Tedix user identity",
			);
		}
		const { policy } = await readPolicyStateFor(context, actor.id, orgId);
		const byTurnType = await getReplyDraftAcceptance(
			context.db,
			{ orgId, targetUserId: actor.id, since: input.since },
			policy.eligibility,
		);
		return { byTurnType, policy: policy.eligibility };
	});

/** The caller's drafting tedis, ranked by replies that stood. */
export const getReplyDraftLeaderboardProcedure =
	readOs.getReplyDraftLeaderboard.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const actor = await verifiedActiveWorkActor(context, orgId);
		if (actor.type !== "user") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Reply-draft leaderboard belongs to a Tedix user identity",
			);
		}
		const tedis = await getReplyDraftLeaderboard(context.db, {
			orgId,
			targetUserId: actor.id,
			since: input.since,
			todaySince: input.todaySince,
		});
		const levels = await readReplyDraftLevels(
			context.db,
			orgId,
			tedis.map((row) => row.tediId),
		);
		return {
			tedis: tedis.map((row) => ({
				...row,
				level: levels.get(row.tediId) ?? null,
			})),
		};
	});

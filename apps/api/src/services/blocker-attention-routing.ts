import { preferredVerificationDelegate } from "@tedix/db/queries/work-items/approval-actors";
import {
	isEvidenceCheckQuestion,
	isRoutineWorkQuestion,
	needsHumanWorkAttention,
	ownerOnlyAskClass,
	requiresOwnerApproval,
} from "@tedix/api-contract/utils/human-only-ask";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { queryWorkItemBlockers } from "@tedix/db/queries/work-items/relations";
import type { BaseContext } from "../rpc/orpc";
import type { VerifiedActiveWorkActor } from "../rpc/routers/work-items-principal";

/**
 * Assigns investigation, never approval or execution authority. An agent's
 * question outside the owner-only classes goes to the named answerer; the
 * answerer itself may still ask the owner (an escalation).
 */
export async function blockerAttentionRouting(
	context: BaseContext,
	orgId: string,
	actor: VerifiedActiveWorkActor,
	input: {
		kind: string;
		subject: string;
		prompt: string;
		workItemId?: string;
		metadata?: Record<string, unknown>;
		requestedFrom?: { type: string; id: string };
	},
	linkedWork?: Awaited<ReturnType<typeof getWorkItemById>>,
) {
	if (!["question", "input"].includes(input.kind)) return null;
	const m = input.metadata ?? {};
	if (actor.type === "user") return null;
	if (needsHumanWorkAttention(input)) return null;
	const attention = m.attention;
	const asksForFacts =
		input.kind === "question" &&
		attention &&
		typeof attention === "object" &&
		"kind" in attention &&
		attention.kind === "fact_check";
	let work =
		linkedWork !== undefined
			? linkedWork
			: input.workItemId
				? await getWorkItemById(context.db, input.workItemId, orgId)
				: null;
	if (input.workItemId && !work) return null;
	if (requiresOwnerApproval(work ?? null)) return null;
	const investigation =
		asksForFacts ||
		m.source === "commitment_followup" ||
		(m.source === "agent-turn-end" &&
			m.schema === "tedix.decision-capture.v1") ||
		isRoutineWorkQuestion(input) ||
		isEvidenceCheckQuestion(input.subject);
	// The gate: anything outside the owner-only classes has another answerer.
	const gated = !investigation && ownerOnlyAskClass(input) === null;
	if (!investigation && !gated) return null;
	if (typeof m.blockerWorkItemId === "string" && work) {
		const blockers = await queryWorkItemBlockers(context.db, work.id, orgId, {
			blockerWorkItemId: m.blockerWorkItemId,
		});
		if (
			!blockers.some(
				(b) =>
					b.id === m.blockerWorkItemId &&
					!["completed", "cancelled"].includes(b.disposition),
			)
		)
			return null;
		work = await getWorkItemById(context.db, m.blockerWorkItemId, orgId);
		if (!work || requiresOwnerApproval(work)) return null;
	}
	const ownerId =
		input.requestedFrom?.type === "user"
			? input.requestedFrom.id
			: work?.accountableOwnerType === "user"
				? work.accountableOwnerId
				: null;
	const lead = ownerId
		? await preferredVerificationDelegate(context.db, orgId, ownerId)
		: null;
	const answerer =
		lead ??
		(work?.stewardType === "tedi" && work.stewardId
			? { type: "tedi" as const, id: work.stewardId }
			: work?.accountableOwnerType === "tedi" && work.accountableOwnerId
				? { type: "tedi" as const, id: work.accountableOwnerId }
				: null);
	if (
		gated &&
		(!answerer || (answerer.type === actor.type && answerer.id === actor.id))
	)
		return null;
	const target = answerer ?? actor;
	return {
		target,
		toLeadAgent: lead?.type === "external_agent",
		reason: gated
			? "Not an owner-only ask (approval, sign-in or consent, money, outbound, legal or people); the named answerer answers from evidence or escalates."
			: "Routine blocker investigation belongs to the machine owner; execution still requires admission.",
		evidenceRef: work ? `/work/items/${work.id}` : null,
	};
}

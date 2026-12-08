import { preferredVerificationDelegate } from "@tedix/db/queries/work-items/delegated-approvals";
import routing from "@tedix/api-contract/assets/blocker-attention.v1.json";
import { needsHumanWorkAttention } from "@tedix/api-contract/utils/human-only-ask";
import { getWorkItemById } from "@tedix/db/queries/work-items/crud";
import { queryWorkItemBlockers } from "@tedix/db/queries/work-items/relations";
import type { BaseContext } from "../rpc/orpc";
import type { VerifiedActiveWorkActor } from "../rpc/routers/work-items-principal";

/** Assigns investigation, never approval or execution authority. */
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
	let work = input.workItemId
		? await getWorkItemById(context.db, input.workItemId, orgId)
		: null;
	if (input.workItemId && !work) return null;
	if (
		!asksForFacts &&
		!(input.kind === "question" && work?.workKind === "coding") &&
		m.source !== "commitment_followup" &&
		!(
			m.source === "agent-turn-end" && m.schema === "tedix.decision-capture.v1"
		) &&
		!new RegExp(routing.routineSubjectPattern, "i").test(input.subject)
	)
		return null;
	if (typeof m.blockerWorkItemId === "string" && work) {
		const blockers = await queryWorkItemBlockers(context.db, work.id, orgId);
		if (
			!blockers.some(
				(b) =>
					b.id === m.blockerWorkItemId &&
					!["completed", "cancelled"].includes(b.disposition),
			)
		)
			return null;
		work = await getWorkItemById(context.db, m.blockerWorkItemId, orgId);
		if (!work) return null;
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
	const target =
		lead ??
		(work?.stewardType === "tedi" && work.stewardId
			? { type: "tedi" as const, id: work.stewardId }
			: work?.accountableOwnerType === "tedi" && work.accountableOwnerId
				? { type: "tedi" as const, id: work.accountableOwnerId }
				: actor);
	return {
		target,
		reason:
			"Routine blocker investigation belongs to the machine owner; execution still requires admission.",
		evidenceRef: work ? `/work/items/${work.id}` : null,
	};
}

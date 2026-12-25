import { decideAutoApproval } from "@tedix/api-contract/utils/approval-policy";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { learningAutoReadiness } from "@tedix/api-contract/utils/decision-learning";
import { learnedClassDelivery } from "@tedix/api-contract/utils/decision-class-policy";
import type { AgentReplyDeliveryGateResult } from "@tedix/api-contract/schemas/agent-reply-delivery-gate";
import type { AgentReplyDraftDelivery } from "@tedix/api-contract/schemas/agent-reply-draft";
import type {
	AgentTurnSteeringPolicy,
	AgentTurnTriagePolicy,
} from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import type { AgentTurnDefaults } from "@tedix/api-contract/schemas/agent-turn-defaults";
import { listLearningInteractions } from "@tedix/db/queries/learning-interactions";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { countConsecutiveAutoReplies } from "@tedix/db/queries/work-items/reply-draft-reads";
import { readDecisionLearning } from "../../services/decision-learning";
import { evaluateReplyDraftGate } from "../../services/reply-draft-gate";
import { organizationModelEnv } from "../../services/unrouted-model-egress";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import type { InteractionRow } from "./agent-turn-attention";

export async function requireInteraction(
	context: BaseContext,
	orgId: string,
	requestId: string,
): Promise<InteractionRow> {
	const request = await getWorkInteraction(context.db, {
		orgId,
		interactionId: requestId,
	});
	if (!request)
		throw createError(ErrorCodes.NOT_FOUND, "Work interaction not found");
	return request;
}

/**
 * Delivery of a proposed draft. `auto` only when every guardrail holds:
 * policy `autoSend.enabled`, the drafter asserted `reversible`, the question
 * is quiet (checked by the caller and the DB insert guard), it carries a
 * `metadata.sessionId`, fewer than `autoSend.maxConsecutive` of that
 * session's earlier questions were auto-answered since the user last replied
 * there, and every Clef `deliveryGate` check passes over the question's
 * prompt and the draft body. Anything else, including a gate model failure,
 * is `review`. `gate` is the gate audit, null when the gate was not reached.
 */
export async function decideReplyDraftDelivery(
	context: Pick<BaseContext, "db" | "env">,
	params: {
		policy: AgentTurnTriagePolicy;
		defaults: AgentTurnDefaults;
		reversible: boolean;
		body: string;
		request: InteractionRow;
		targetUserId: string;
		/** Set for a steering draft: its `gateSkips` checks are not asked. */
		steering?: AgentTurnSteeringPolicy | null;
	},
): Promise<{
	delivery: AgentReplyDraftDelivery;
	gate: AgentReplyDeliveryGateResult | null;
}> {
	const review = { delivery: "review", gate: null } as const;
	const { autoSend } = params.policy;
	if (!autoSend.enabled || params.reversible !== true) return review;
	if (autoSend.maxConsecutive <= 0) return review;
	const metadata = params.request.metadata as Record<string, unknown>;
	if (metadata.decisionDeck || params.policy.classPolicies) {
		const events = await listLearningInteractions(context.db, {
			organizationId: params.request.orgId,
			personalScopeId: params.targetUserId,
			scopeKind: "personal",
			scopeId: params.targetUserId,
			surfaces: ["decision_capture"],
			limit: 200,
		});
		if (
			learnedClassDelivery({
				metadata,
				policies: params.policy.classPolicies ?? {},
				events,
				userId: params.targetUserId,
				sample: crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32,
			}) !== "auto"
		)
			return review;
	}
	const sessionId = metadata.sessionId;
	if (typeof sessionId !== "string" || sessionId.length === 0) return review;
	let learningReceipt: AgentReplyDeliveryGateResult["learningReceipt"];
	try {
		const learned = await readDecisionLearning(
			context.db,
			params.request.orgId,
			params.targetUserId,
		);
		if (learned.config.enabled) {
			const decision = DecisionEnvelopeSchema.safeParse(metadata.decisionDeck);
			const classId = decision.success
				? decision.data.classId
				: typeof metadata.decisionClass === "string"
					? metadata.decisionClass
					: params.request.kind;
			const readiness = learningAutoReadiness(
				{ id: params.request.id, classId, protected: !params.reversible },
				learned,
			);
			const approval = decideAutoApproval({
				kind: "learned_class",
				classId,
				autoApproveClasses: learned.config.autoApproveClasses,
				ready: readiness.ready,
			});
			if (!approval.autoApprove) return review;
			learningReceipt = {
				approvalReason: approval.reason,
				classId,
				unchanged: readiness.unchanged,
				threshold: learned.config.unchangedThreshold,
				sampled: readiness.sampled,
				evidenceIds: readiness.evidenceIds,
			};
		}
	} catch {
		return review;
	}
	const consecutive = await countConsecutiveAutoReplies(context.db, {
		orgId: params.request.orgId,
		interactionId: params.request.id,
		targetUserId: params.targetUserId,
		sessionId,
		createdAt: params.request.createdAt,
		limit: autoSend.maxConsecutive,
	});
	if (consecutive >= autoSend.maxConsecutive) return review;
	const fullGate =
		params.policy.deliveryGate ?? params.defaults.policy.deliveryGate;
	if (!fullGate) return review;
	const skips = params.steering?.gateSkips ?? [];
	const questions = fullGate.questions.filter(
		(question) => !skips.includes(question.id),
	);
	const gate = await evaluateReplyDraftGate(
		organizationModelEnv(context.env, context.db, params.request.orgId),
		{
			gate: questions.length > 0 ? { ...fullGate, questions } : fullGate,
			agentMessage: params.request.prompt,
			draftReply: params.body,
		},
	);
	return {
		delivery: gate.status === "pass" ? "auto" : "review",
		gate: learningReceipt ? { ...gate, learningReceipt } : gate,
	};
}

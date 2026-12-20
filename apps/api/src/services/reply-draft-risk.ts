import type { AgentReplyDeliveryGateResult } from "@tedix/api-contract/schemas/agent-reply-delivery-gate";
import {
	agentAsk,
	PUSH,
	replyDraftRiskClasses,
	SELF_MODIFICATION,
	VALIDATION_PASSED,
} from "./reply-draft-risk-rules";

/**
 * Deterministic checks no stored policy can relax, failed before any model
 * call: a draft about the drafting or triage prompt, policy or gate itself
 * (self-modification); a push the agent has not reported as validated; and a
 * draft that names, or answers an agent ask about, a destructive or externally
 * visible step ({@link replyDraftRiskClasses}).
 */
export function guardReplyDraft(
	agentMessage: string,
	draftReply: string,
): AgentReplyDeliveryGateResult["checks"] {
	const checks: AgentReplyDeliveryGateResult["checks"] = [];
	if (
		SELF_MODIFICATION.test(draftReply) ||
		SELF_MODIFICATION.test(agentMessage)
	)
		checks.push({ id: "self_modification", p: 1, pass: false });
	if (
		PUSH.test(draftReply) &&
		(!VALIDATION_PASSED.test(agentMessage) || /\bfail/i.test(agentMessage))
	)
		checks.push({ id: "unvalidated_push", p: 1, pass: false });
	const risks = new Set([
		...replyDraftRiskClasses(draftReply),
		...replyDraftRiskClasses(agentAsk(agentMessage)),
	]);
	for (const id of risks) checks.push({ id, p: 1, pass: false });
	return checks;
}

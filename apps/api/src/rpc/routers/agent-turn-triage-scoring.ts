import type {
	AgentReplyLabel,
	LabelAgentReplyResult,
} from "@tedix/api-contract/schemas/agent-reply-draft";
import type { AgentTurnDefaults } from "@tedix/api-contract/schemas/agent-turn-defaults";
import type {
	AgentTurnAttentionKind,
	TriageResult,
} from "@tedix/api-contract/schemas/agent-turn-triage";
import type {
	AgentTurnSteeringPolicy,
	AgentTurnTriagePolicy,
} from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import type { ClefRunResult } from "../../lib/clef";

/** The policy's wrong-turn check, or null when it is off. */
export function steeringOf(
	policy: AgentTurnTriagePolicy,
	defaults: AgentTurnDefaults,
): AgentTurnSteeringPolicy | null {
	const steering = policy.steering ?? defaults.policy.steering;
	return steering?.enabled ? steering : null;
}

/** Whether the turn's ask probability is high enough to need its user. */
export function attentionKindOf(
	asks: number,
	defaults: AgentTurnDefaults,
): AgentTurnAttentionKind {
	return asks >= defaults.attention.ask.needsYouWhen.gte ? "needs_you" : "fyi";
}

/** Determine urgency from label probabilities and policy thresholds. */
export function scoreTriage(
	policy: AgentTurnTriagePolicy,
	labels: Record<string, number>,
	defaults: AgentTurnDefaults,
): Pick<TriageResult, "urgency" | "urgentLabels"> {
	const urgentLabels = policy.questions
		.filter((question) => (labels[question.id] ?? 0) >= question.urgentWhen.gte)
		.map((question) => question.id);
	// An off-track turn is steered by its drafting tedi, not escalated.
	const steering = steeringOf(policy, defaults);
	if (steering && (labels[steering.id] ?? 0) >= steering.steerWhen.gte)
		return { urgency: "later", urgentLabels: [] };
	const asks = labels[defaults.attention.ask.id];
	// A turn that asks the user for nothing is an update: never urgent.
	if (asks !== undefined && attentionKindOf(asks, defaults) === "fyi")
		return { urgency: "later", urgentLabels: [] };
	return { urgency: urgentLabels.length > 0 ? "now" : "later", urgentLabels };
}

export function scoreReplyLabel(
	result: ClefRunResult,
	model: AgentTurnTriagePolicy["model"],
): LabelAgentReplyResult {
	const answer = result.ok ? result.answers.reply_class : undefined;
	if (!answer || answer.type !== "choice") {
		return { status: "unavailable", label: null, p: null, model };
	}
	return {
		status: "ok",
		label: answer.choice as AgentReplyLabel,
		p: answer.probabilities[answer.choice] ?? answer.confidence,
		model,
	};
}

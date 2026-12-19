import type {
	AgentReplyDeliveryGatePolicy,
	AgentReplyDeliveryGateResult,
} from "@tedix/api-contract/schemas/agent-reply-delivery-gate";

/** Pure scoring step: per-check verdicts and the overall status. */
export function scoreReplyDraftGate(
	gate: AgentReplyDeliveryGatePolicy,
	probabilities: Record<string, number>,
): Pick<AgentReplyDeliveryGateResult, "status" | "checks"> {
	const checks = gate.questions.map((question) => {
		const p = probabilities[question.id];
		const pass =
			typeof p === "number" &&
			("gte" in question.autoWhen
				? p >= question.autoWhen.gte
				: p <= question.autoWhen.lte);
		return { id: question.id, p: p ?? 0, pass };
	});
	return {
		status: checks.every((check) => check.pass) ? "pass" : "fail",
		checks,
	};
}

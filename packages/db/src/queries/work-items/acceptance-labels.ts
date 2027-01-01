import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkItem } from "../../schema/work-items";

type LabelInput = Pick<WorkItem, "title"> &
	Partial<Pick<WorkItem, "description" | "riskLevel" | "workKind">>;

export function acceptedWorkRiskLevel(
	item: Pick<WorkItem, "riskLevel" | "workKind">,
): WorkItem["riskLevel"] {
	return item.riskLevel !== "critical" &&
		(item.workKind === "finance" || item.workKind === "outbound")
		? "high"
		: item.riskLevel;
}

/** Routing advice recorded at acceptance. Admission still uses the approved risk. */
export function workAcceptanceLabels(
	item: LabelInput,
	doneLooksLike?: string,
): Record<string, JsonValue> {
	const title = item.title.slice(0, 4000);
	const description = item.description?.slice(0, 4000);
	const outcome = doneLooksLike?.slice(0, 4000);
	const scope = [title, description, outcome].join(" ");
	const declaredRisk = acceptedWorkRiskLevel({
		workKind: item.workKind ?? "operations",
		riskLevel: item.riskLevel ?? "medium",
	});
	const high = declaredRisk === "high" || declaredRisk === "critical";
	const readOnly =
		/^(?:read|list|summari[sz]e|format|proofread|translate|rename|draft|count|transcribe)\b/i.test(
			item.title.trim(),
		);
	const hard =
		/\b(?:architect(?:ure)?|redesign|migrat\w*|incident|root cause|reconcil\w*|cross[- ](?:team|system|provider|service)|multi[- ]step)\b/i.test(
			scope,
		);
	const routine = readOnly && !hard && !high;
	const low = item.riskLevel === "low" || routine;
	const complexity = hard ? "hard" : routine ? "mechanical" : "general";
	const risk = high ? "high" : low ? "low" : "medium";
	const complexityReason = hard
		? "The scope calls for coordination, investigation, or a substantial change"
		: routine
			? "The requested result is a bounded, familiar task"
			: "The result needs judgment or verification";
	const riskReason = high
		? "the Work kind or declared risk calls for extra care"
		: low
			? "the likely impact is limited"
			: "the task may change a shared result";
	return {
		complexity,
		routingRisk: risk,
		labelReason: `${complexityReason}, and ${riskReason}.`,
	};
}

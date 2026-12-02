import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkItem } from "../../schema/work-items";

type LabelInput = Pick<WorkItem, "title"> &
	Partial<Pick<WorkItem, "description" | "riskLevel">>;

/** Routing advice recorded at acceptance. Admission still uses the approved risk. */
export function workAcceptanceLabels(
	item: LabelInput,
	doneLooksLike?: string,
): Record<string, JsonValue> {
	const scope = [item.title, item.description, doneLooksLike]
		.map((part) => part?.slice(0, 4000))
		.join(" ");
	const high =
		/\b(?:production|live)\s+(?:data|database|records|credentials|customers?|migration|deployment|system)\b|\b(?:deploy(?:ed|ing|ments?|s)?|roll\s*back|refunds?|payments?|billing|payroll|permissions?|credentials?|access\s+(?:rules|control|grants?))\b/i.test(
			scope,
		) ||
		item.riskLevel === "high" ||
		item.riskLevel === "critical";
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
		? "the scope or declared risk calls for care around live systems, money, or access"
		: low
			? "the likely impact is limited"
			: "the task may change a shared result";
	return {
		complexity,
		routingRisk: risk,
		labelReason: `${complexityReason}, and ${riskReason}.`,
	};
}

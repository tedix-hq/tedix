import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { withoutEscalationLists } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import type { WorkItem } from "../../schema/work-items";

type LabelInput = Pick<WorkItem, "title"> &
	Partial<Pick<WorkItem, "description" | "riskLevel">>;

// Text can ask for a calculation, summary or draft about money without
// asking the executor to change a financial record or move money.
const financialChanges = [
	/\b(?:approve|cancel|change|charge|collect|create|delete|edit|execute|issue|make|post|process|publish|record|reverse|run|schedule|send|submit|update|void)\s+(?:(?:a|an|the|this|that|our|your|their|new|existing|customer|supplier|vendor|outstanding|overdue|recurring|actual|real|live)\s+){0,5}(?:billing|refunds?|payments?|payroll|invoic(?:e|es|ing)|money transfers?|credit cards?)\b/i,
	/\b(?:pay|refund|reimburse|charge|bill|transfer)\s+(?:(?:a|an|the|this|that|our|your|their|outstanding|overdue|supplier|vendor|customer)\s+){0,4}(?:invoices?|orders?|bills?|fees?|charges?|expenses?|suppliers?|vendors?|customers?|money|funds|\p{Sc}\s*\d[\d,.]*)(?!\w)/iu,
	/\b(?:billing|refunds?|payments?|payroll|invoices?|invoicing)\.[\w.-]+\b/i,
];

const highRiskScope = [
	/\b(?:sign[- ]?in|log[- ]?in|authentication|authorization|permissions?|access[- ]control|access grants?|role grants?)\b/i,
	...financialChanges,
	/\b(?:destructive (?:data |database )?migrations?|(?:drop|delete|purge|overwrite) (?:the )?(?:existing |production |live )?(?:tables?|data(?:bases?)?|records?|columns?))\b/i,
	/\b(?:outbound (?:communications?|messages?|e-?mail)|(?:send|publish) (?:an? |the )?(?:customer |external |public |outbound )?(?:e-?mails?|messages? to (?:customers?|external recipients?)|public announcements?))\b/i,
	/\b(?:production|live) (?:security polic(?:y|ies)|firewall rules?|network access rules?|content security policy|CSP)\b/i,
];

const dottedToolName = /\b[A-Za-z][\w-]*(?:\.[A-Za-z][\w-]*)+/g;
const readOperation =
	/^(?:get|list|read|search|query|describe|show|count|fetch|find|lookup|view|inspect|summari[sz]e)(?:_|$)/i;

// A quoted read tool such as billing.get_agent_usage names what is read, not
// an action on billing; a write tool such as billing.update_plan still counts.
function withoutReadToolNames(text: string) {
	return text.replace(dottedToolName, (name) =>
		readOperation.test(name.slice(name.lastIndexOf(".") + 1)) ? "" : name,
	);
}

export function acceptedWorkRiskLevel(
	item: Pick<WorkItem, "title" | "description" | "riskLevel" | "workKind">,
	doneLooksLike?: string,
): WorkItem["riskLevel"] {
	if (item.riskLevel === "critical" || item.riskLevel === "high")
		return item.riskLevel;
	const scope = withoutEscalationLists(
		withoutReadToolNames(
			[item.title, item.description, doneLooksLike].join("\n"),
		),
	);
	return item.workKind === "finance" ||
		item.workKind === "outbound" ||
		highRiskScope.some((signal) => signal.test(scope))
		? "high"
		: item.riskLevel;
}

/** Routing advice recorded at acceptance. Admission still uses the approved risk. */
export function workAcceptanceLabels(
	item: LabelInput,
	doneLooksLike?: string,
): Record<string, JsonValue> {
	const scope = withoutReadToolNames(
		[item.title, item.description, doneLooksLike]
			.map((part) => part?.slice(0, 4000))
			.join(" "),
	);
	const high =
		/\b(?:production|live)\s+(?:data|database|records|credentials|customers?|migration|deployment|system)\b|\b(?:deploy(?:ed|ing|ments?|s)?|roll\s*back|permissions?|credentials?|access\s+(?:rules|control|grants?))\b/i.test(
			scope,
		) ||
		financialChanges.some((signal) => signal.test(scope)) ||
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

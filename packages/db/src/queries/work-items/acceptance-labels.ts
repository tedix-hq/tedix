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

const accessObject =
	/(?:(?:a|an|the|this|that|our|your|their|existing|new|live|production|organi[sz]ation|workspace|project|user|member|admin|guest|viewer|editor|owner|role|read|write|read-only|single|[\w@.-]+['’]s)\s+){0,5}(?:single[- ]sign[- ]on|sign[- ]?in|log[- ]?in|authentication|authori[sz]ation|permissions?|access|roles?|memberships?|SSO|MFA|passwords?)\b/;
const accessObjectChanges = [
	new RegExp(
		/^(?:add|allow|block|change|configure|create|delete|disable|edit|enable|enforce|fix|grant|implement|modify|remove|replace|require|reset|restore|restrict|revoke|set|turn (?:on|off)|update)\s+/
			.source + accessObject.source,
		"i",
	),
	/^(?:assign|give|grant|remove|revoke)\s+(?:[\w@.'’-]+\s+){1,4}(?:access|permissions?|(?:admin|editor|viewer|owner)\s+roles?)\b/i,
];
// In "update the access guide", access describes the object being edited.
const documentationSuffix =
	/^[-\s]+(?:(?:controls?|settings?|polic(?:y|ies)|rules?|configuration)[-\s]+)?(?:docs?|documentation|guides?|handbooks?|instructions?|manuals?|runbooks?|tutorials?|articles?)\b/i;
const requestPrefix =
	/^(?:(?:[-*]\s+)|(?:please|(?:can|could|would|will) you|(?:we|I) (?:(?:need|want|would like)(?: you| us)? to|have to|should|must)|(?:we|I)['’]d like (?:you to|to)|let['’]s)\s+)+/i;
const textRequest =
	/^(?:draft|explain|describe|summari[sz]e|(?:write|compose|rewrite|translate|proofread)\s+(?:[\w-]+\s+){0,5}(?:sentences?|text|answers?|explanations?|summaries|notes?|guides?|documentation|instructions?|paragraphs?))\b/i;

// Require an access subject and a requested change, as in "access must be revoked".
const passiveAccessChange = new RegExp(
	"^" +
		accessObject.source +
		/(?:[-\s]+(?:controls?|settings?|polic(?:y|ies)|rules?|configuration))?\s+(?:(?:needs?|has|have|ought) to|must|should)\s+be\s+(?:added|allowed|assigned|blocked|changed|configured|created|deleted|disabled|edited|enabled|enforced|fixed|given|granted|implemented|modified|removed|replaced|required|reset|restored|restricted|revoked|set|turned (?:on|off)|updated)\b/
			.source,
	"i",
);

const accessChanges = [
	/^(?:(?:add|invite|remove)\s+(?:[\w@.'’-]+\s+){1,4}(?:to|from)\s+(?:the\s+)?(?:organi[sz]ation|workspace|project)|(?:sign|log)[- ]in\s+(?:to|as|using|with))\b/i,
	/^(?:(?:change|limit|restrict) who can (?:sign in|log in|access)|(?:make|promote)\s+[\w@.'’-]+\s+(?:to\s+)?(?:an?\s+)?(?:admin|editor|viewer|owner))\b/i,
	/^(?:call|execute|run|use)\s+`?(?:(?:auth|access|permissions?|roles?)\.[\w.]+|[\w.]+\.(?:add|apply|assign|change|grant|invite|remove|revoke|update)_(?:[\w]+_)?(?:access|members?|permissions?|roles?|sign_in|login)(?:_\w+)?)\b/i,
];

// Match requested actions at clause boundaries. Embedded instructions in a
// guide, such as "explain how to grant and revoke access", are text to write.
function accessActionClauses(field: string) {
	return withoutEscalationLists(withoutReadToolNames(field))
		.split(/\r?\n|[.!?;](?:\s|$)|,\s+(?:and\s+)?then\s+/i)
		.flatMap((sentence) =>
			/\b(?:how to|steps to|instructions (?:for|to))\b/i.test(sentence)
				? [sentence]
				: sentence.split(/\s+(?:and(?:\s+then)?|then)\s+/i),
		)
		.map((clause) => clause.trim().replace(requestPrefix, ""))
		.filter(Boolean);
}

function matchesAccessObject(
	action: string,
	target: "access" | "documentation",
) {
	return accessObjectChanges.some((signal) => {
		const match = signal.exec(action);
		return (
			match &&
			documentationSuffix.test(action.slice(match[0].length)) ===
				(target === "documentation")
		);
	});
}

function changesAccess(action: string) {
	return (
		passiveAccessChange.test(action) ||
		accessChanges.some((signal) => signal.test(action)) ||
		matchesAccessObject(action, "access")
	);
}

function requestsAccessChange(item: LabelInput, doneLooksLike = "") {
	const request = [item.title, item.description ?? ""].flatMap(
		accessActionClauses,
	);
	if (request.some(changesAccess)) return true;

	const outcome = accessActionClauses(doneLooksLike);
	const [firstClause, ...additionalClauses] = outcome;
	// A text deliverable can open with a sentence stating a requirement.
	// Still check direct commands and separately stated outcome requirements.
	const beginsWithDraftText =
		firstClause &&
		passiveAccessChange.test(firstClause) &&
		request.some(
			(action) =>
				textRequest.test(action) ||
				matchesAccessObject(action, "documentation"),
		);
	return (beginsWithDraftText ? additionalClauses : outcome).some(
		changesAccess,
	);
}

const highRiskScope = [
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
		requestsAccessChange(item, doneLooksLike) ||
		highRiskScope.some((signal) => signal.test(scope))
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
	const scope = withoutReadToolNames(
		[title, description, outcome].join("\n"),
	).replaceAll("\n", " ");
	const high =
		/\b(?:production|live)\s+(?:data|database|records|credentials|customers?|migration|deployment|system)\b|\b(?:deploy(?:ed|ing|ments?|s)?|roll\s*back|credentials?)\b/i.test(
			scope,
		) ||
		requestsAccessChange({ title, description }, outcome) ||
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

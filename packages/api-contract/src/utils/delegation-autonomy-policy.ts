import {
	trustedRecipientSkipsCard,
	type TrustedRecipientDecision,
} from "./email-trusted-recipients";
import criticalActions from "../assets/critical-actions.v1.json";

/** Exact provider bindings, never display names or text inside arguments. */
export function reviewedConnectedEffect(input: {
	providerId: string | null;
	toolName: string | undefined;
	args?: Record<string, unknown>;
}): "read" | "bounded_write" | undefined {
	for (const rule of criticalActions.reviewedConnectedEffects) {
		if (
			rule.providerId !== input.providerId ||
			rule.toolName !== input.toolName
		)
			continue;
		if ("operation" in rule) {
			if (input.args?.operation !== rule.operation) continue;
			if (
				Object.keys(input.args ?? {}).some(
					(key) =>
						!["operation", "args", "confirmDestructive", "reason"].includes(
							key,
						),
				)
			)
				continue;
		}
		return rule.riskTier as "read" | "bounded_write";
	}
	return undefined;
}

export interface DelegationAutonomyPolicy {
	version: 1;
	/**
	 * Highest risk that runs without a person's decision. "high" is the
	 * organization's explicit auto mode; critical and unclassified work and the
	 * human-reserved action classes still ask at either level.
	 */
	maxRisk: "medium" | "high";
	askForClasses?: string[];
	policyPack?: { id: string; version: number };
}

export function parseDelegationAutonomyPolicy(
	raw: unknown,
): DelegationAutonomyPolicy | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const value = raw as Record<string, unknown>;
	return value.version === 1 &&
		(value.maxRisk === "medium" || value.maxRisk === "high")
		? {
				version: 1,
				maxRisk: value.maxRisk,
				...(value.policyPack &&
				typeof value.policyPack === "object" &&
				"id" in value.policyPack &&
				typeof value.policyPack.id === "string" &&
				"version" in value.policyPack &&
				typeof value.policyPack.version === "number"
					? {
							policyPack: {
								id: value.policyPack.id,
								version: value.policyPack.version,
							},
						}
					: {}),
				...(Array.isArray(value.askForClasses)
					? {
							askForClasses: value.askForClasses.filter(
								(item): item is string => typeof item === "string",
							),
						}
					: {}),
			}
		: undefined;
}

const builtinToolPolicies: Record<
	string,
	{
		riskTier: string;
		blastRadius: string;
		ownSessionRisk?: string;
		argumentPolicy?: string;
	}
> = criticalActions.builtinToolPolicies;

export function builtinToolPolicyMetadata(name: string) {
	return Object.hasOwn(builtinToolPolicies, name)
		? builtinToolPolicies[name]
		: undefined;
}

const criticalActionRules = criticalActions.classes.map((rule) => ({
	id: rule.id,
	pattern: new RegExp(rule.pattern, "i"),
	filePattern:
		"filePattern" in rule && typeof rule.filePattern === "string"
			? new RegExp(rule.filePattern, "i")
			: null,
}));

// Invoice fields and record identifiers ("7-day payment terms", order
// "Buy-20116") describe a document, not a payment or a purchase.
const neutralPhrasePatterns = criticalActions.neutralPhrases.map(
	(pattern) => new RegExp(pattern, "gi"),
);

// Match the whole read, so a request to include values or perform another
// action cannot borrow the metadata exception. Credential files stay gated.
const credentialMetadataReadPattern =
	/^\s*(?:[\w-]+[.:])?(?:list[ -]+api[ -]+keys|(?:list|read|get|describe)[ -]+(?:api[ -]+keys?|credentials?|access[ -]+tokens?)[ -]+metadata)(?:[ -]+only)?\s*[.!]?\s*$/i;

const imperativeReadLeadPattern = new RegExp(
	criticalActions.imperativeReads.leadPattern,
	"i",
);
const imperativeReadActionPattern = new RegExp(
	criticalActions.imperativeReads.actionPattern,
	"i",
);
const imperativeCredentialMetadataPattern = new RegExp(
	criticalActions.imperativeReads.credentialMetadataPattern,
	"i",
);
const credentialValuePattern = new RegExp(
	criticalActions.imperativeReads.credentialValuePattern,
	"i",
);

// "do not finalize, send or book" negates every verb in the list, not only
// the first one; a non-verb word ends the list ("never delete anything or pay").
const negatedVerbs = criticalActions.negatedVerbs.join("|");
const negatedVerbListPattern = new RegExp(
	`\\b(?:do not|don't|don’t|never)\\s+(?:(?:${negatedVerbs})\\s*(?:,|\\bor\\b|\\band\\b|\\bnor\\b)\\s*)*(?:${negatedVerbs})\\b(?:\\s*(?:,|\\bor\\b|\\band\\b|\\bnor\\b)\\s*(?:${negatedVerbs})\\b)*`,
	"gi",
);

// A negated list may mix reserved verbs with ordinary ones ("do not create,
// edit, send or change anything"). It counts only as a list of at least two
// that ends the negation ("anything", "it", or the end of the clause), so
// "don't edit, send the report to the customer" stays an instruction to send.
const negatedListMembers = [
	...criticalActions.negatedVerbs,
	...criticalActions.negatedListVerbs,
].join("|");
const negatedMixedListPattern = new RegExp(
	`\\b(?:do not|don't|don’t|never)\\s+(?:(?:${negatedListMembers})\\s*(?:,|\\bor\\b|\\band\\b|\\bnor\\b)\\s*)+(?:${negatedListMembers})\\b(?=\\s+(?:anything|any\\s+\\w+|it|them)\\b|\\s*(?:[.;!?]|$))`,
	"gi",
);

const objectListPolicy = criticalActions.negatedObjectLists;
const negatedObjectMemberPattern = new RegExp(
	`^(?:${negatedListMembers}|${objectListPolicy.additionalVerbs.join("|")})\\s+(${objectListPolicy.objects.join("|")})$`,
	"i",
);
const negatedObjectClausePattern = new RegExp(
	`\\b(?:do not|don't|don’t|never)\\s+([^;!?\\r\\n]{1,${objectListPolicy.maxCharacters + 1}}?)(?=[;!?\\r\\n]|$|\\.(?:\\s|$))`,
	"gi",
);

// Only complete lists of reviewed noun arguments borrow the leading negation.
// Unknown prose, nested actions and dotted paths remain subject to the gate.
function withoutNegatedObjectLists(content: string): string {
	return content.replace(negatedObjectClausePattern, (clause, body: string) => {
		if (clause.length > objectListPolicy.maxCharacters) return clause;
		const finalMember = /^(.*?)(?:,\s*|\s+)(?:or|nor)\s+([^,]+)$/i.exec(body);
		const prefix = finalMember?.[1];
		const last = finalMember?.[2];
		if (prefix === undefined || last === undefined) return clause;
		const members = [...prefix.split(","), last];
		if (
			members.length < objectListPolicy.minMembers ||
			members.length > objectListPolicy.maxMembers ||
			!members.every((member) => {
				const object = negatedObjectMemberPattern.exec(member.trim())?.[1];
				return (
					object !== undefined &&
					object.split(/\s+/).length <= objectListPolicy.maxObjectTokens
				);
			})
		)
			return clause;
		return " ";
	});
}

// "Escalate to the owner only: money, legal, identity, production deletions"
// lists what the tedi must hand back instead of doing; it asks for none of it.
// Only short noun members qualify: a member led by an action verb ("Escalate
// to the owner: delete the database") stays subject to the gate.
const escalationListPattern =
	/\bescalat(?:e|ions?)\b(?:\s+(?:to|with)\s+(?:the\s+)?[\w.@'’-]+)?(?:\s+only)?(?:\s*:\s*|\s+(?:only\s+)?(?:for|on|about)\s+)([^.;!?\r\n]{1,400}?)(?=\s*(?:[.;!?\r\n]|$))/gi;
const escalationMemberPattern = /^[a-z][\w'’/-]*(?:\s+[a-z][\w'’/-]*){0,3}$/i;
const actionVerbLead = new RegExp(
	`^(?:${[...criticalActions.negatedVerbs, ...criticalActions.negatedListVerbs, ...objectListPolicy.additionalVerbs].join("|")}|drop|destroy|purge|trash|transfer|refund|charge|buy|grant|revoke|rotate|sign|accept|execute|remove|invite|set|configure|repair|raise|increase|lower|issue|settle|void)\\b`,
	"i",
);

export function withoutEscalationLists(content: string): string {
	return content.replace(escalationListPattern, (clause, list: string) => {
		const members = list
			.split(/\s*,\s*|\s+(?:or|and|nor)\s+/i)
			.map((member) => member.replace(/^(?:or|and)\s+/i, "").trim())
			.filter(Boolean);
		return members.length > 0 &&
			members.every(
				(member) =>
					escalationMemberPattern.test(member) && !actionVerbLead.test(member),
			)
			? " "
			: clause;
	});
}

// A request that declares its effect is a draft creates or edits a record a
// human still has to finalize; the classes that describe the finalized effect
// (payment, external message, publication) do not apply to the draft itself.
const draftOnlyPattern = new RegExp(criticalActions.draftOnly.pattern, "i");
const draftOnlyWaivedClasses = new Set(criticalActions.draftOnly.waivedClasses);

const PURPOSE_REPAIR_CLASSES = new Set(["maintenance", "incident", "hygiene"]);
const PURPOSE_REPAIR_KEYS = new Set([
	"id",
	"workClass",
	"purposeExceptionExpiresAt",
	"expectedWorkItemVersion",
	"confirmDestructive",
	"reason",
]);

/**
 * A Work update that only repairs operational purpose: an operational class
 * and/or a renewed exception window, nothing else. The API still requires an
 * owner/admin, keeps an existing class and caps the window at 30 days; any
 * other field leaves the update unclassified, so it still asks.
 */
export function isWorkItemPurposeRepairCall(args: unknown): boolean {
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	const call = args as Record<string, unknown>;
	if (typeof call.id !== "string" || !call.id.trim()) return false;
	if (
		call.workClass === undefined &&
		call.purposeExceptionExpiresAt === undefined
	)
		return false;
	if (
		call.workClass !== undefined &&
		!PURPOSE_REPAIR_CLASSES.has(call.workClass as string)
	)
		return false;
	if (
		call.purposeExceptionExpiresAt !== undefined &&
		(typeof call.purposeExceptionExpiresAt !== "string" ||
			Number.isNaN(Date.parse(call.purposeExceptionExpiresAt)))
	)
		return false;
	if (call.reason !== undefined && typeof call.reason !== "string")
		return false;
	if (
		call.confirmDestructive !== undefined &&
		typeof call.confirmDestructive !== "boolean"
	)
		return false;
	return Object.keys(call).every((key) => PURPOSE_REPAIR_KEYS.has(key));
}

export function nativeToolAutonomyRisk(
	name: string,
): "low" | "medium" | "high" | "unknown" {
	return criticalActions.nativeLowRiskTools.includes(name)
		? "low"
		: criticalActions.nativeMediumRiskTools.includes(name)
			? "medium"
			: criticalActions.nativeHighRiskTools.includes(name)
				? "high"
				: "unknown";
}

/** Proxy tools enforce critical actions at the inner tool boundary, not on quoted data. */
export function nativeToolActionContent(name: string, args: unknown): string {
	if (
		criticalActions.nativePathActions.includes(name) &&
		args !== null &&
		typeof args === "object"
	) {
		const paths = JSON.stringify(
			Object.fromEntries(
				Object.entries(args).filter(([key]) =>
					criticalActions.nativePathArgumentKeys.includes(key),
				),
			),
		);
		return [
			name,
			...criticalActionRules
				.filter((rule) => rule.filePattern?.test(paths))
				.map((rule) => rule.id),
		].join(" ");
	}
	return criticalActions.nativeArgumentActions.includes(name)
		? `${name} ${JSON.stringify(args)}`
		: name;
}

/**
 * Pasted one-line commit subjects ("abc1234 fix(auth): ...") are quoted data,
 * not instructions; action classifiers read the request without them.
 */
export function withoutQuotedCommitSubjects(content: string): string {
	return content.replace(
		/^[ \t]*[0-9a-f]{7,40}[ \t]+[a-z]+(?:\([^)\r\n]*\))?!?:[^\r\n]*$/gim,
		" ",
	);
}

/**
 * A question about what we must or how to do something ("Do we have to send
 * e-invoices?", "How do I pay the supplier?"), or what is true ("Which
 * payments failed this week?", "What is the password policy?"), asks for an
 * answer, not the act. Polite requests ("Can you send ...?", "When could you
 * pay ...?") stay actionable, and so does any instruction outside the question.
 */
function withoutKnowledgeQuestions(content: string): string {
	return content
		.replace(
			/(^|[\n.!?;:])([ \t]*(?:\d+[.)][ \t]*)?)(?:(?:do|does|must|should|shall)[ \t]+(?:we|i|they)\b(?:[ \t]+(?:have|need)[ \t]+to)?|(?:are|is|am)[ \t]+(?:we|i|they|it)[ \t]+(?:required|obliged|obligated|supposed|allowed)[ \t]+to|(?:how|when|why)[ \t]+(?:do|does|should|to)\b)[^?\n]*\?/gi,
			"$1$2record?",
		)
		.replace(
			/(^|[\n.!?;:])([ \t]*(?:\d+[.)][ \t]*)?)(?:what|which|who|whose|where|when|how[ \t]+(?:much|many|often|long))\b(?![^?\n]*\b(?:can|could|would|will|shall)[ \t]+(?:you|we|someone|they)\b)[^?\n]*\?/gi,
			"$1$2record?",
		);
}

/**
 * A question to a person about data, money, messages or publishing must cite
 * what it is based on. The server refuses it otherwise, so a form can cite the
 * task before it sends.
 */
export function needsDecisionSources(content: string): boolean {
	return humanReservedActionClasses(content).some((kind) =>
		["delete_data", "money", "external_message", "public_publish"].includes(
			kind,
		),
	);
}

/** Shared by Home, the runtime, and local lanes; tool names use the same vocabulary. */
export function humanReservedActionClasses(content: string): string[] {
	// A read-only comparison can describe a paid option without authorizing it.
	// Strip only the cost description; positive payment/spend instructions survive.
	const unquoted = withoutKnowledgeQuestions(
		withoutEscalationLists(withoutQuotedCommitSubjects(content)),
	);
	const actionContent = (
		/^\s*(?:research|compare|evaluate)\b/i.test(unquoted) &&
		/\bno spending\b/i.test(unquoted)
			? unquoted.replace(/\bcosts? money\b/gi, "costs")
			: unquoted
	)
		.replace(
			/\bno\s+(?:(?:external\s+)?(?:messages?|emails?|sends?|publication|money|spending|credentials?|permissions?|deletions?)\b\s*(?:,\s*|\b(?:or|and)\b\s*)?)+/gi,
			" ",
		)
		// Statement rows and charges named as records to analyse are not payments.
		.replace(
			/\b(?:bank|card)(?:\s+or\s+(?:bank|card))?\s+(?:statements?|transactions?|exports?)\b/gi,
			"statement",
		)
		.replace(
			/\b(?:identical|duplicate|duplicated|same-amount)\s+(?:\w+\s+)?charges\b/gi,
			"rows",
		)
		// A keep rule names protected subjects ("anything whose blocker involves a
		// client, money or credentials stays keep"); it asks for no such action.
		.replace(
			/\b(?:involv(?:e|es|ing)|mention(?:s|ing)?|concern(?:s|ing)|about)\s+(?:(?:an?|the)\s+)?(?:clients?|customers?|money|credentials?|secrets?|passwords?)(?:\s*,\s*(?:(?:an?|the)\s+)?(?:clients?|customers?|money|credentials?|secrets?|passwords?))*(?=[^.;!?\n]*\b(?:stays?|remains?|kept|keep)\b)/gi,
			" ",
		);
	// An explicitly internal Today/Feed post is not a public-channel publication.
	// An external destination or a different publication instruction stays gated.
	const publicationContent =
		/\bToday\s*\/\s*(?:Feed|Activity)\s+post\b/i.test(actionContent) &&
		!/\b(?:public|publicly|external|social|linkedin|reddit|facebook|instagram|twitter|tweet|blog)\b/i.test(
			actionContent,
		)
			? actionContent.replace(
					/\bpublish (?:it|the internal correction)(?=\s*(?:[.!?;]|$|and\s+read\b))/gi,
					"save the internal post",
				)
			: actionContent;
	const actionable = withoutNegatedObjectLists(publicationContent)
		.replace(/\b(?:do not|don't|don’t|never)\s+`[^`\r\n]+`/gi, " ")
		.replace(
			/\bcredential(?:\/token)?\s+(?:code|lane|cache band)\b/gi,
			"source module",
		)
		.replace(
			/\b(?:do not|don't|don’t|never)\s+read\s+(?:`[^`\r\n]+`|"[^"\r\n]+"|'[^'\r\n]+'|[^\s;,!?]+)(?=\s*(?:$|[.!?;,]|\b(?:and|or|but|then|however|while|before|after|also|except)\b))/gi,
			" ",
		)
		.replace(negatedMixedListPattern, " ")
		.replace(negatedVerbListPattern, " ")
		.replace(/\bno\s+(?:bulk\s+outreach\s+or\s+)?automatic\s+sends\b/gi, " ")
		.replace(
			/\b(?:reviews?|approves?)\s+(?:every|each|all)\s+(?:messages?|emails?|drafts?)\s+before\s+sending\b/gi,
			" ",
		);
	const normalized = neutralPhrasePatterns
		.reduce(
			(text, pattern) => text.replace(pattern, "record"),
			actionable.replace(/([a-z])([A-Z])/g, "$1 $2"),
		)
		.replace(/[_:.]/g, " ");
	const draftOnly = draftOnlyPattern.test(normalized);
	const credentialMetadataRead = credentialMetadataReadPattern.test(
		actionable.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " "),
	);
	// Every clause must be a read. A following action cannot borrow its lead verb.
	const clauses = imperativeReadLeadPattern.test(actionable)
		? actionable
				.split(/[;:!?\r\n,]|\.(?=\s|$)|\s+(?:and|or|but|then|before|after)\s+/i)
				.filter((clause) => clause.trim())
		: [];
	const imperativeRead =
		clauses.length > 0 &&
		clauses.every((clause) => imperativeReadLeadPattern.test(clause)) &&
		!imperativeReadActionPattern.test(normalized);
	// These whole-clause forms describe metadata, never a file path or values.
	const imperativeCredentialMetadataRead =
		imperativeRead &&
		!credentialValuePattern.test(actionable) &&
		clauses.every((clause) => imperativeCredentialMetadataPattern.test(clause));
	return criticalActionRules
		.filter(
			(rule) =>
				!(
					(rule.id === "money" && imperativeRead) ||
					(rule.id === "credentials" && imperativeCredentialMetadataRead)
				) &&
				((rule.pattern.test(normalized) &&
					!(rule.id === "credentials" && credentialMetadataRead)) ||
					rule.filePattern?.test(actionable)),
		)
		.map((rule) => rule.id)
		.filter((id) => !(draftOnly && draftOnlyWaivedClasses.has(id)));
}

/**
 * Whether a declared tool action type names a platform-critical class (money,
 * external messages, publishing, credentials, access, deletion, legal,
 * production settings). Such a type always asks; no organization can opt in.
 */
export function isPlatformCriticalActionType(actionType: string): boolean {
	const type = actionType.trim().toLowerCase();
	return (
		criticalActionRules.some((rule) => rule.id === type) ||
		humanReservedActionClasses(type).length > 0
	);
}

/**
 * In an organization's auto mode (`maxRisk: "high"`) a delegation starts
 * whatever words its brief uses. Starting a tedi is not itself the critical
 * action: the tedi's own tool calls are rated again when it makes them. Home
 * still asks first when the Work itself is high risk and names a reserved action.
 */
export function delegationBriefStartsInAutoMode(
	policy: DelegationAutonomyPolicy | null | undefined,
	classId: string | undefined,
): boolean {
	return (
		policy?.version === 1 &&
		policy.maxRisk === "high" &&
		classId?.startsWith("delegation:") === true
	);
}

/** Tools that run a command inside the tedi's own cloud computer. */
const CLOUD_COMPUTER_COMMAND_CLASSES = new Set([
	"native:exec",
	"native:run_git",
]);

/**
 * In an organization's auto mode a command in the tedi's own cloud computer
 * runs whatever text it carries, such as file content that mentions
 * publishing. The computer holds no standing credentials and refuses pushes
 * and protected paths on facts. Every other tool call is rated by its words.
 */
export function cloudComputerCommandRunsInAutoMode(
	policy: DelegationAutonomyPolicy | null | undefined,
	classId: string | undefined,
): boolean {
	return (
		policy?.version === 1 &&
		policy.maxRisk === "high" &&
		classId !== undefined &&
		CLOUD_COMPUTER_COMMAND_CLASSES.has(classId)
	);
}

export function decideAutonomousAction(input: {
	policy?: DelegationAutonomyPolicy | null;
	risk: "low" | "medium" | "high" | "critical" | "unknown";
	content: string;
	classId?: string;
	/** Stored-list decision for a tedi email send; see email-trusted-recipients. */
	trustedRecipientSend?: Pick<TrustedRecipientDecision, "trusted"> | null;
}): { autoApprove: boolean; reason: string } {
	const reserved =
		delegationBriefStartsInAutoMode(input.policy, input.classId) ||
		cloudComputerCommandRunsInAutoMode(input.policy, input.classId)
			? []
			: humanReservedActionClasses(input.content);
	if (
		input.policy?.askForClasses?.includes("*") ||
		(input.classId && input.policy?.askForClasses?.includes(input.classId))
	)
		return {
			autoApprove: false,
			reason: `human correction requires approval for ${input.classId}`,
		};
	if (
		trustedRecipientSkipsCard({
			reservedClasses: reserved,
			decision: input.trustedRecipientSend,
		})
	)
		return { autoApprove: true, reason: "trusted recipient" };
	if (reserved.length)
		return {
			autoApprove: false,
			reason: `human-reserved: ${reserved.join(", ")}`,
		};
	const ceiling =
		input.policy?.version === 1 ? input.policy.maxRisk : undefined;
	const withinCeiling =
		input.risk === "low" ||
		input.risk === "medium" ||
		(input.risk === "high" && ceiling === "high");
	if (!withinCeiling)
		return {
			autoApprove: false,
			reason: `${input.risk} risk requires human approval`,
		};
	return ceiling === "medium" || ceiling === "high"
		? { autoApprove: true, reason: `autonomy v1: ${input.risk} risk` }
		: { autoApprove: false, reason: "no autonomy policy configured" };
}

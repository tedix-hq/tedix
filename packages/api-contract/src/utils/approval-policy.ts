import {
	declaredAutoApproval,
	parseDeclaredToolClass,
} from "./tool-declared-class";
import {
	trustedRecipientSkipsCard,
	type TrustedRecipientDecision,
} from "./email-trusted-recipients";
import criticalActions from "../assets/critical-actions.v1.json";
import organizationAutonomy from "../assets/organization-autonomy.v1.json";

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
	maxRisk: "medium";
	askForClasses?: string[];
	policyPack?: { id: string; version: number };
}

export function parseDelegationAutonomyPolicy(
	raw: unknown,
): DelegationAutonomyPolicy | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const value = raw as Record<string, unknown>;
	return value.version === 1 && value.maxRisk === "medium"
		? {
				version: 1,
				maxRisk: "medium",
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

/** Shared by Home, the runtime, and local lanes; tool names use the same vocabulary. */
export function humanReservedActionClasses(content: string): string[] {
	// A read-only comparison can describe a paid option without authorizing it.
	// Strip only the cost description; positive payment/spend instructions survive.
	const unquoted = withoutKnowledgeQuestions(
		withoutQuotedCommitSubjects(content),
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

export function decideAutonomousAction(input: {
	policy?: DelegationAutonomyPolicy | null;
	risk: "low" | "medium" | "high" | "critical" | "unknown";
	content: string;
	classId?: string;
	/** Stored-list decision for a tedi email send; see email-trusted-recipients. */
	trustedRecipientSend?: Pick<TrustedRecipientDecision, "trusted"> | null;
}): { autoApprove: boolean; reason: string } {
	const { autoApprove, reason } = decideAutoApproval({
		kind: "autonomy",
		...input,
	});
	return { autoApprove, reason };
}

// ---------------------------------------------------------------------------
// Kernel governance policy (parsed from PolicyPackDefinition.governancePolicy)
// ---------------------------------------------------------------------------

/**
 * Governance policy fields recognized by the kernel's approval and delegation
 * paths. Stored as the `governancePolicy` JSON bag on a policy pack; unknown
 * keys are ignored so adding fields here is backward compatible.
 *
 * approvalTtlHours   — how long a pending approval request stays open before
 *                      it auto-expires (deny on timeout). Default 24h; max
 *                      168h (1 week). Mirrors a common ask_timeout:86400 default.
 * maxDelegationsPerTurn — maximum number of child tedi delegations one Home
 *                      turn may issue, counting the dispatch tool call itself
 *                      as the first delegation (analogous to a common
 *                      spawn_bounds.max_dispatches_per_turn pattern). Default 4;
 *                      max 20. Fail-closed past the cap.
 * coordinationTtlHours — how long an unanswered status/FYI request (Work
 *                      interaction kind `coordination`) addressed to a person
 *                      stays open before the interaction sweep expires it.
 *                      Counted from creation or the last refresh
 *                      (`metadata.refreshedAt`). Default 48h; max 168h.
 * writeTier          — the trusted-write auto-approve tier. A LOW-RISK write on
 *                      an explicitly trusted tool auto-resolves through the same
 *                      approval latch (resolvedBy:'policy') instead of parking
 *                      behind a human card. Absent ⇒ EVERY write stays
 *                      human-gated (fail-closed default). See
 *                      {@link decideKernelWriteApproval}.
 */
export interface KernelGovernancePolicy {
	autonomy?: DelegationAutonomyPolicy;
	approvalTtlHours?: number;
	coordinationTtlHours?: number;
	/** Unanswered questions, inputs and handoffs to a person. Default 7 days. */
	requestTtlHours?: number;
	maxDelegationsPerTurn?: number;
	writeTier?: KernelWriteTierPolicy;
	/**
	 * `false` when the organization opted out of the platform default
	 * (`governancePolicy.autonomy: false`); absent means the default applies.
	 */
	platformAutonomy?: false;
	/**
	 * The organization's changes to the everyday default, read from its
	 * auto-approval settings, not from the policy pack.
	 */
	autoApproval?: OrganizationAutoApproval;
	/**
	 * Rollout switch for the MCP gateway's autonomous third-party write gate.
	 * Absent/false preserves the legacy scoped agent auto-confirm posture;
	 * true requires each destructive external/non-managed-MCP tool to declare
	 * an explicit D1 approvalPolicy before Code Mode may dispatch it.
	 */
	requireExplicitThirdPartyApprovalPolicy?: boolean;
}

/** Coarse risk classification of a proposed provider write. */
export type KernelWriteRiskTier = "low" | "medium" | "high";

/**
 * Trusted-write auto-approve tier. The kernel's symmetric analogue of the
 * delegation governance hook (`deriveRequiresApproval`): writes default to
 * human-gated, and ONLY a tool explicitly named in {@link trustedTools} is
 * eligible for auto-approve — and even then only when the write is LOW risk.
 *
 * trustedTools       — allowlist of tools eligible for low-risk auto-approve.
 *                      Entries are case-insensitive and take the forms
 *                      `"app:tool"` (exact), `"app:*"` (any tool on an app), or
 *                      `"*"` (any write — use sparingly). Capped at
 *                      {@link MAX_TRUSTED_TOOLS}.
 * autoApproveLowRisk — master switch. Defaults to ON when trustedTools is
 *                      present; set to `false` to keep the allowlist defined but
 *                      hard-disable auto-approve (kill switch) without dropping
 *                      the list.
 */
export interface KernelWriteTierPolicy {
	trustedTools?: string[];
	autoApproveLowRisk?: boolean;
}

const APPROVAL_TTL_DEFAULT_HOURS = 24;
const APPROVAL_TTL_MIN_HOURS = 1;
const APPROVAL_TTL_MAX_HOURS = 168; // 1 week

/** Bounds for `coordinationTtlHours`; the D1 interaction sweep applies the same. */
export const COORDINATION_TTL_DEFAULT_HOURS = 48;
export const COORDINATION_TTL_MIN_HOURS = 1;
export const COORDINATION_TTL_MAX_HOURS = 168;

export const REQUEST_TTL_DEFAULT_HOURS = 168;
export const REQUEST_TTL_MIN_HOURS = 1;
export const REQUEST_TTL_MAX_HOURS = 8760;

const FAN_OUT_CAP_DEFAULT = 4;
const FAN_OUT_CAP_MIN = 1;
const FAN_OUT_CAP_MAX = 20;

/** Defense-in-depth cap on a trusted-tool allowlist length. */
const MAX_TRUSTED_TOOLS = 50;

/**
 * Clamp a numeric value to [min, max], rounding to an integer. Returns null
 * when value is not a finite number — callers decide whether to use a fallback.
 */
function clampIntOrNull(
	value: unknown,
	min: number,
	max: number,
): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	return Math.min(max, Math.max(min, Math.round(value)));
}

function clampInt(
	value: unknown,
	min: number,
	max: number,
	fallback: number,
): number {
	return clampIntOrNull(value, min, max) ?? fallback;
}

/**
 * Parse the raw `governancePolicy` JSON bag from a policy pack definition into
 * a typed {@link KernelGovernancePolicy}. Unknown keys are silently dropped.
 * Fields with invalid (non-numeric) values are omitted — callers fall back to
 * defaults via {@link resolveApprovalTtlHours} and {@link resolveKernelFanOutCap}.
 */
export function parseKernelGovernancePolicy(
	raw: unknown,
): KernelGovernancePolicy {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const record = raw as Record<string, unknown>;
	const out: KernelGovernancePolicy = {};
	if (record.approvalTtlHours !== undefined) {
		const ttl = clampIntOrNull(
			record.approvalTtlHours,
			APPROVAL_TTL_MIN_HOURS,
			APPROVAL_TTL_MAX_HOURS,
		);
		if (ttl !== null) out.approvalTtlHours = ttl;
	}
	if (record.coordinationTtlHours !== undefined) {
		const ttl = clampIntOrNull(
			record.coordinationTtlHours,
			COORDINATION_TTL_MIN_HOURS,
			COORDINATION_TTL_MAX_HOURS,
		);
		if (ttl !== null) out.coordinationTtlHours = ttl;
	}
	if (record.requestTtlHours !== undefined) {
		const ttl = clampIntOrNull(
			record.requestTtlHours,
			REQUEST_TTL_MIN_HOURS,
			REQUEST_TTL_MAX_HOURS,
		);
		if (ttl !== null) out.requestTtlHours = ttl;
	}
	if (record.maxDelegationsPerTurn !== undefined) {
		const cap = clampIntOrNull(
			record.maxDelegationsPerTurn,
			FAN_OUT_CAP_MIN,
			FAN_OUT_CAP_MAX,
		);
		if (cap !== null) out.maxDelegationsPerTurn = cap;
	}
	const autonomy = parseDelegationAutonomyPolicy(record.autonomy);
	if (autonomy) out.autonomy = autonomy;
	if (platformAutonomyOptedOut(raw)) out.platformAutonomy = false;
	if (record.writeTier !== undefined) {
		const writeTier = parseWriteTierPolicy(record.writeTier);
		if (writeTier) out.writeTier = writeTier;
	}
	if (typeof record.requireExplicitThirdPartyApprovalPolicy === "boolean") {
		out.requireExplicitThirdPartyApprovalPolicy =
			record.requireExplicitThirdPartyApprovalPolicy;
	}
	return out;
}

/**
 * Parse the `writeTier` sub-bag. Invalid/empty input yields `null` so the
 * caller omits the field entirely — keeping the fail-closed default (no
 * writeTier ⇒ every write human-gated).
 */
function parseWriteTierPolicy(raw: unknown): KernelWriteTierPolicy | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const out: KernelWriteTierPolicy = {};
	if (Array.isArray(record.trustedTools)) {
		const tools = record.trustedTools
			.filter((value): value is string => typeof value === "string")
			.map((value) => value.trim())
			.filter((value) => value.length > 0)
			.slice(0, MAX_TRUSTED_TOOLS);
		if (tools.length > 0) out.trustedTools = tools;
	}
	if (typeof record.autoApproveLowRisk === "boolean") {
		out.autoApproveLowRisk = record.autoApproveLowRisk;
	}
	return Object.keys(out).length > 0 ? out : null;
}

/** A proposed write the governance tier reasons about. */
export interface KernelWriteApprovalProposal {
	appSlug: string;
	toolName: string;
	riskTier: KernelWriteRiskTier;
}

/**
 * The gating decision for a proposed write. `autoResolve:false` means the write
 * parks behind a human approval card (today's universal behavior);
 * `autoResolve:true` means the audit row is STILL created but auto-resolved
 * (resolvedBy:'policy') — the per-click tax is removed, the audit trail is not.
 */
export interface KernelWriteApprovalDecision {
	autoResolve: boolean;
	source: "policy" | "session" | null;
	reason: string;
}

/**
 * Whether `app:tool` is covered by an allowlist entry. Entries are
 * case-insensitive: `"app:tool"` (exact), `"app:*"` (any tool on the app),
 * `"*:tool"` (one tool on any app), or `"*"` / `"*:*"` (any write).
 * Empty/whitespace entries are ignored.
 */
export function writeToolMatchesAllowlist(
	appSlug: string,
	toolName: string,
	allowlist: readonly string[] | null | undefined,
): boolean {
	if (!allowlist || allowlist.length === 0) return false;
	const app = appSlug.trim().toLowerCase();
	const tool = toolName.trim().toLowerCase();
	if (!app || !tool) return false;
	const exact = `${app}:${tool}`;
	const appWild = `${app}:*`;
	const toolWild = `*:${tool}`;
	for (const raw of allowlist) {
		const entry = raw.trim().toLowerCase();
		if (!entry) continue;
		if (entry === "*" || entry === "*:*") return true;
		if (entry === exact || entry === appWild || entry === toolWild) return true;
	}
	return false;
}

/**
 * Decide whether a proposed write auto-resolves or stays human-gated. The
 * kernel's symmetric analogue of `deriveRequiresApproval` for delegation.
 *
 * FAIL-CLOSED: the default is a human gate. A write auto-resolves only when
 *   1. it is session pre-authorized — the operator named this exact tool (or an
 *      `app:*` wildcard) in the conversation-scoped allowlist; OR
 *   2. it is policy-trusted AND low risk — the tool is in
 *      `writeTier.trustedTools`, the write is `riskTier:"low"`, and
 *      `writeTier.autoApproveLowRisk` is not disabled.
 *
 * A high-risk (destructive/irreversible) write NEVER auto-resolves via policy —
 * only an explicit session pre-authorization can carry one through, because
 * that is a deliberate per-conversation operator grant.
 */
export function decideKernelWriteApproval(input: {
	policy?: KernelGovernancePolicy | null;
	sessionAllowlist?: readonly string[] | null;
	proposal: KernelWriteApprovalProposal;
}): KernelWriteApprovalDecision {
	const decision = decideAutoApproval({ kind: "kernel_write", ...input });
	return {
		autoResolve: decision.autoApprove,
		source: decision.source ?? null,
		reason: decision.reason,
	};
}

const platformOperations = organizationAutonomy.operations.map((operation) => ({
	id: operation.id,
	label: operation.label,
	pattern: new RegExp(operation.pattern, "i"),
	endpointPattern: new RegExp(operation.endpointPattern),
	callablePattern: new RegExp(operation.callablePattern),
}));

/** The default groups of everyday operations, in display order. */
export const PLATFORM_AUTO_APPROVAL_GROUPS: ReadonlyArray<{
	id: string;
	label: string;
}> = platformOperations.map(({ id, label }) => ({ id, label }));

/**
 * An organization's changes to the platform default: default groups it
 * switched off, and single tools it added or removed. Tool entries are bare
 * tool names, as {@link autoApprovalToolName} returns them.
 */
export interface OrganizationAutoApproval {
	disabledGroups: string[];
	addedTools: string[];
	removedTools: string[];
}

export const ORGANIZATION_ADDED_AUTO_APPROVAL = {
	id: "organization_added",
	label: "Tools your organization added",
} as const;

/** The bare tool name the default and organization lists match on. */
export function autoApprovalToolName(toolName: string): string {
	return (
		toolName.trim().split(/[.:]/).at(-1)?.split("__").at(-1)?.toLowerCase() ??
		""
	);
}

export function isInternalWorkAttemptMessage(
	toolName: string,
	endpoint?: string | null,
): boolean {
	return (
		endpoint === "workItems/sendAttemptMessage" &&
		autoApprovalToolName(toolName) === "send_work_attempt_message"
	);
}

/**
 * The everyday operation class a tool belongs to, or null. Classifies the
 * tool itself (its final name segment), never the request text: a Work item
 * whose description mentions money is still a Work item create. A tool whose
 * own name names a critical action is never one, whatever the organization
 * set. Without `organization`, only the platform default applies.
 */
export function platformAutonomousOperation(
	toolName: string,
	/** Tedix API route (`router/procedure`) when the tool is Tedix's own RPC. */
	rpcEndpoint?: string | null,
	organization?: OrganizationAutoApproval | null,
): { id: string; label: string } | null {
	const name = autoApprovalToolName(toolName);
	const endpoint = rpcEndpoint?.trim() ?? "";
	if (!name) return null;
	if (
		!isInternalWorkAttemptMessage(name, endpoint) &&
		(humanReservedActionClasses(name).length ||
			humanReservedActionClasses(endpoint).length)
	)
		return null;
	if (organization?.removedTools.includes(name)) return null;
	const callable = toolName.trim();
	const operation = platformOperations.find(
		(entry) =>
			!organization?.disabledGroups.includes(entry.id) &&
			(entry.pattern.test(name) ||
				(callable !== "" && entry.callablePattern.test(callable)) ||
				(endpoint !== "" && entry.endpointPattern.test(endpoint))),
	);
	if (operation) return { id: operation.id, label: operation.label };
	return organization?.addedTools.includes(name)
		? { ...ORGANIZATION_ADDED_AUTO_APPROVAL }
		: null;
}

/**
 * The platform default every organization runs under unless its active
 * policy pack sets `governancePolicy.autonomy: false`: low and medium risk
 * in-organization operations need no human approval, critical actions do.
 */
export const PLATFORM_DEFAULT_AUTONOMY: DelegationAutonomyPolicy =
	parseDelegationAutonomyPolicy(organizationAutonomy.defaultAutonomy) ?? {
		version: 1,
		maxRisk: "medium",
	};

/** Whether a raw governancePolicy bag opts the organization out of the platform default. */
export function platformAutonomyOptedOut(raw: unknown): boolean {
	return (
		!!raw &&
		typeof raw === "object" &&
		!Array.isArray(raw) &&
		(raw as Record<string, unknown>).autonomy === false
	);
}

/**
 * Return the approval TTL (in hours) from a governance policy, falling back to
 * the safe 24-hour default when the field is absent or invalid.
 */
export function resolveApprovalTtlHours(
	policy: KernelGovernancePolicy | null | undefined,
): number {
	return clampInt(
		policy?.approvalTtlHours,
		APPROVAL_TTL_MIN_HOURS,
		APPROVAL_TTL_MAX_HOURS,
		APPROVAL_TTL_DEFAULT_HOURS,
	);
}

/**
 * Return the per-turn delegation fan-out cap from a governance policy. The cap
 * counts the dispatch tool call itself (the first delegation), so a cap of 4
 * allows at most 4 child tedi dispatches per turn. Falls back to
 * {@link FAN_OUT_CAP_DEFAULT} when absent.
 */
export function resolveKernelFanOutCap(
	policy: KernelGovernancePolicy | null | undefined,
): number {
	return clampInt(
		policy?.maxDelegationsPerTurn,
		FAN_OUT_CAP_MIN,
		FAN_OUT_CAP_MAX,
		FAN_OUT_CAP_DEFAULT,
	);
}

export interface RuntimeApprovalResolverPrincipal {
	subject?: string;
	authType?: string;
	scopes?: string[];
	clientId?: string;
}

const INTERNAL_AUTH_TYPES = new Set(["gateway-token", "service-binding"]);
const APPROVAL_SCOPES = new Set([
	"*",
	"platform:admin",
	"mcp:messaging.admin",
	"mcp:messaging.write",
	"tedi:permissions.write",
	"tedis:write",
	"tedis:admin",
]);

export interface RuntimeApprovalAuthority {
	allowed: boolean;
	provenance: "attributed" | "unattributed";
	reason: string;
}

export interface RuntimeApprovalTimeoutDecision {
	expired: boolean;
	terminalStatus: "expired" | null;
	defaultDecision: "deny" | null;
	reason: string;
}

export interface RuntimeInputGateDecision {
	allowed: boolean;
	reason: string;
}

export type RuntimeApprovalReviewIntent =
	| "tool_write"
	| "workstation_attach"
	| "runtime_permission"
	| "browser_takeover"
	| "unknown";
export type RuntimeApprovalReviewState =
	| "requires_decision"
	| "resolved"
	| "closed";
export type RuntimeApprovalReviewDecisionMode =
	| "approve_or_reject"
	| "no_action";
export type RuntimeApprovalReviewOutcome =
	| "approved"
	| "rejected"
	| "cancelled"
	| "expired";
export type RuntimeApprovalReviewEvidenceKind =
	| "approval_request"
	| "conversation"
	| "home_run"
	| "runtime_run"
	| "tedi"
	| "delegate_tedi"
	| "tool_call"
	| "trace_bundle"
	| "workflow"
	| "browser_session"
	| "work_item";

export interface RuntimeBrowserTakeoverInteraction {
	type: "browser_takeover";
	reason: "login" | "mfa" | "captcha" | "consent" | "operator_takeover";
	sessionId: string;
	mode: "tab";
	targets: Array<{
		targetId: string;
		url: string;
		pageUrl: string | null;
		title: string | null;
	}>;
	urlExpiresAt: string;
}

export interface RuntimeApprovalReviewEvidenceRef {
	kind: RuntimeApprovalReviewEvidenceKind;
	id: string;
}

export interface RuntimeApprovalReviewSemantics {
	intent: RuntimeApprovalReviewIntent;
	state: RuntimeApprovalReviewState;
	decisionMode: RuntimeApprovalReviewDecisionMode;
	outcome: RuntimeApprovalReviewOutcome | null;
	safetyDefault: "deny_on_timeout";
	summary: string;
	operatorQuestion: string;
	timeout: RuntimeApprovalTimeoutDecision;
	evidenceRefs: RuntimeApprovalReviewEvidenceRef[];
	interaction: RuntimeBrowserTakeoverInteraction | null;
}

export type RuntimeApprovalResolutionStatus = "approved" | "rejected";
export type RuntimeApprovalAuditStatus =
	| RuntimeApprovalResolutionStatus
	| "cancelled"
	| "expired";
export type RuntimeApprovalAuditAction =
	`approval.${RuntimeApprovalAuditStatus}`;

export function runtimeApprovalResolutionStatus(
	approved: boolean,
): RuntimeApprovalResolutionStatus {
	return approved ? "approved" : "rejected";
}

export function runtimeApprovalAuditAction(input: {
	status: RuntimeApprovalAuditStatus;
}): RuntimeApprovalAuditAction {
	return `approval.${input.status}`;
}

export function runtimeApprovalResolverMetadata(input: {
	authority: RuntimeApprovalAuthority;
	extraMetadata?: Record<string, unknown>;
	principal?: RuntimeApprovalResolverPrincipal;
	source: string;
}): Record<string, unknown> {
	const principal = input.principal;
	const metadata: Record<string, unknown> = {
		...input.extraMetadata,
		source: input.source,
		resolverProvenance: input.authority.provenance,
		resolverPolicyReason: input.authority.reason,
	};
	if (principal?.authType) metadata.resolvedByAuthType = principal.authType;
	if (principal?.subject) metadata.resolvedBySubject = principal.subject;
	if (principal?.clientId) metadata.resolvedByClientId = principal.clientId;
	return metadata;
}

export function runtimeApprovalResolvedPayload(input: {
	approved: boolean;
	metadata?: Record<string, unknown>;
	resolution?: string;
}): {
	status: RuntimeApprovalResolutionStatus;
	approved: boolean;
	resolution?: string;
	metadata: Record<string, unknown>;
} {
	const payload: {
		status: RuntimeApprovalResolutionStatus;
		approved: boolean;
		resolution?: string;
		metadata: Record<string, unknown>;
	} = {
		status: runtimeApprovalResolutionStatus(input.approved),
		approved: input.approved,
		metadata: input.metadata ?? {},
	};
	if (input.resolution !== undefined) payload.resolution = input.resolution;
	return payload;
}

export function resolveRuntimeApprovalAuthority(input: {
	approved: boolean;
	principal?: RuntimeApprovalResolverPrincipal;
	tediId: string;
}): RuntimeApprovalAuthority {
	if (!input.approved) {
		return {
			allowed: true,
			provenance: input.principal ? "attributed" : "unattributed",
			reason: "deny decisions are safe to record without elevated authority",
		};
	}
	const principal = input.principal;
	if (!principal) {
		return {
			allowed: false,
			provenance: "unattributed",
			reason: "approval allow decision has no attributable resolver",
		};
	}
	const internalSelf =
		INTERNAL_AUTH_TYPES.has(principal.authType ?? "") &&
		(!principal.subject || principal.subject === input.tediId);
	if (internalSelf) {
		return {
			allowed: false,
			provenance: "unattributed",
			reason: "approval allow decision came from the runtime owner itself",
		};
	}
	const hasApprovalScope = (principal.scopes ?? []).some((scope) =>
		APPROVAL_SCOPES.has(scope),
	);
	if (!hasApprovalScope) {
		return {
			allowed: false,
			provenance: "attributed",
			reason: "resolver lacks a runtime approval scope",
		};
	}
	return {
		allowed: true,
		provenance: "attributed",
		reason: "resolver has runtime approval authority",
	};
}

export function parseRuntimeApprovalTimestamp(
	value: string | null | undefined,
): number | null {
	if (typeof value !== "string" || value.length === 0) return null;
	const normalized = value.includes("T")
		? value
		: `${value.replace(" ", "T")}Z`;
	const ms = Date.parse(normalized);
	return Number.isNaN(ms) ? null : ms;
}

export function resolveRuntimeApprovalTimeout(input: {
	status: string;
	expiresAt?: string | null;
	now?: number | Date;
}): RuntimeApprovalTimeoutDecision {
	if (input.status === "expired") {
		return {
			expired: true,
			terminalStatus: "expired",
			defaultDecision: "deny",
			reason: "approval row is already expired",
		};
	}
	if (input.status !== "pending") {
		return {
			expired: false,
			terminalStatus: null,
			defaultDecision: null,
			reason: `approval is already ${input.status}`,
		};
	}
	const expiresAt = parseRuntimeApprovalTimestamp(input.expiresAt);
	if (expiresAt === null) {
		return {
			expired: false,
			terminalStatus: null,
			defaultDecision: null,
			reason: "approval expiry timestamp is unavailable",
		};
	}
	const now =
		input.now instanceof Date ? input.now.getTime() : (input.now ?? Date.now());
	if (expiresAt > now) {
		return {
			expired: false,
			terminalStatus: null,
			defaultDecision: null,
			reason: "approval is still within its review window",
		};
	}
	return {
		expired: true,
		terminalStatus: "expired",
		defaultDecision: "deny",
		reason: "approval review window expired",
	};
}

export function resolveRuntimeInputGate(input: {
	channelId?: string;
	senderIsOwner?: boolean;
}): RuntimeInputGateDecision {
	const channelId = input.channelId ?? "";
	const internalChannel =
		channelId === "internal" ||
		channelId.startsWith("agent:") ||
		channelId.startsWith("system:");
	if (input.senderIsOwner === false && !internalChannel) {
		return {
			allowed: false,
			reason: "non-owner external sender cannot submit container work",
		};
	}
	return { allowed: true, reason: "sender is authorized for input" };
}

function recordFrom(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function stringFrom(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function boundedText(value: string, maxLength = 280): string {
	if (value.length <= maxLength) return value;
	return `${value.slice(0, maxLength - 3)}...`;
}

function detectApprovalReviewIntent(input: {
	actionType: string;
	payload: Record<string, unknown>;
}): RuntimeApprovalReviewIntent {
	const actionType = input.actionType.toLowerCase();
	const kind = stringFrom(input.payload.kind)?.toLowerCase();
	const source = stringFrom(input.payload.source)?.toLowerCase();
	if (
		kind === "browser_live_view_takeover" ||
		actionType === "browser.live_view_takeover"
	) {
		return "browser_takeover";
	}
	if (
		kind === "home_tool_write" ||
		actionType === "home.tool_write" ||
		actionType.includes("tool_write")
	) {
		return "tool_write";
	}
	if (
		source === "home.workstation_attach" ||
		actionType === "workstation.attach" ||
		actionType.includes("container") ||
		actionType.includes("handoff")
	) {
		return "workstation_attach";
	}
	if (
		actionType.includes("permission") ||
		actionType.includes("approval") ||
		stringFrom(input.payload.permission) ||
		stringFrom(input.payload.toolCallId)
	) {
		return "runtime_permission";
	}
	return "unknown";
}

function approvalReviewQuestion(intent: RuntimeApprovalReviewIntent): string {
	switch (intent) {
		case "tool_write":
			return "Approve or reject this Home tool write. Approval executes the stored call once; rejection closes it without executing.";
		case "workstation_attach":
			return "Approve or reject this certified workstation attachment before the selected adapter starts work.";
		case "runtime_permission":
			return "Approve or reject this runtime permission request.";
		case "browser_takeover":
			return "Take control of this live browser session, complete the human-only step, then approve to let the tedi continue in the same session.";
		default:
			return "Approve or reject this runtime action.";
	}
}

function pushEvidenceRef(
	refs: RuntimeApprovalReviewEvidenceRef[],
	seen: Set<string>,
	kind: RuntimeApprovalReviewEvidenceKind,
	id: unknown,
): void {
	const value = stringFrom(id);
	if (!value) return;
	const key = `${kind}:${value}`;
	if (seen.has(key)) return;
	seen.add(key);
	refs.push({ kind, id: value });
}

function approvalReviewEvidenceRefs(input: {
	id: string;
	payload: Record<string, unknown>;
	tediId?: string;
	workflowId?: string | null;
}): RuntimeApprovalReviewEvidenceRef[] {
	const refs: RuntimeApprovalReviewEvidenceRef[] = [];
	const seen = new Set<string>();
	pushEvidenceRef(refs, seen, "approval_request", input.id);
	pushEvidenceRef(refs, seen, "tedi", input.tediId);
	pushEvidenceRef(refs, seen, "workflow", input.workflowId);
	pushEvidenceRef(refs, seen, "home_run", input.payload.homeRunId);
	pushEvidenceRef(refs, seen, "runtime_run", input.payload.runId);
	pushEvidenceRef(refs, seen, "conversation", input.payload.conversationId);
	pushEvidenceRef(refs, seen, "conversation", input.payload.homeConversationId);
	pushEvidenceRef(refs, seen, "delegate_tedi", input.payload.delegateToTediId);
	pushEvidenceRef(refs, seen, "tool_call", input.payload.toolCallId);
	pushEvidenceRef(refs, seen, "trace_bundle", input.payload.traceBundleId);
	pushEvidenceRef(refs, seen, "browser_session", input.payload.sessionId);
	pushEvidenceRef(refs, seen, "work_item", input.payload.workItemId);
	const workOrder = recordFrom(input.payload.workOrder);
	pushEvidenceRef(refs, seen, "runtime_run", workOrder?.runId);
	pushEvidenceRef(refs, seen, "trace_bundle", workOrder?.traceBundleId);
	return refs;
}

const BROWSER_TAKEOVER_REASONS = new Set([
	"login",
	"mfa",
	"captcha",
	"consent",
	"operator_takeover",
]);

function safeLiveViewUrl(value: unknown): string | null {
	const raw = stringFrom(value);
	if (!raw) return null;
	try {
		const url = new URL(raw);
		return url.protocol === "https:" && url.hostname === "live.browser.run"
			? url.toString()
			: null;
	} catch {
		return null;
	}
}

function safePageOrigin(value: unknown): string | null {
	const raw = stringFrom(value);
	if (!raw) return null;
	try {
		const url = new URL(raw);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.origin
			: null;
	} catch {
		return null;
	}
}

function browserTakeoverInteraction(
	payload: Record<string, unknown>,
): RuntimeBrowserTakeoverInteraction | null {
	if (stringFrom(payload.kind) !== "browser_live_view_takeover") return null;
	const sessionId = stringFrom(payload.sessionId);
	const reason = stringFrom(payload.reason);
	const urlExpiresAt = stringFrom(payload.urlExpiresAt);
	if (
		!sessionId ||
		!reason ||
		!BROWSER_TAKEOVER_REASONS.has(reason) ||
		!urlExpiresAt ||
		parseRuntimeApprovalTimestamp(urlExpiresAt) === null
	) {
		return null;
	}
	const targets = Array.isArray(payload.targets)
		? payload.targets.flatMap((value) => {
				const target = recordFrom(value);
				const targetId = stringFrom(target?.targetId);
				const url = safeLiveViewUrl(target?.url);
				if (!targetId || !url) return [];
				return [
					{
						targetId,
						url,
						pageUrl: safePageOrigin(target?.pageUrl),
						title: stringFrom(target?.title),
					},
				];
			})
		: [];
	if (targets.length === 0) return null;
	return {
		type: "browser_takeover",
		reason: reason as RuntimeBrowserTakeoverInteraction["reason"],
		sessionId,
		mode: "tab",
		targets,
		urlExpiresAt,
	};
}

function approvalReviewOutcome(input: {
	status: string;
	timeout: RuntimeApprovalTimeoutDecision;
}): RuntimeApprovalReviewOutcome | null {
	if (input.timeout.expired) return "expired";
	if (
		input.status === "approved" ||
		input.status === "rejected" ||
		input.status === "cancelled" ||
		input.status === "expired"
	) {
		return input.status;
	}
	return null;
}

export function runtimeApprovalReviewSemantics(input: {
	actionType: string;
	description?: string | null;
	expiresAt?: string | null;
	id: string;
	payload?: Record<string, unknown> | null;
	status: string;
	tediId?: string;
	workflowId?: string | null;
	now?: number | Date;
}): RuntimeApprovalReviewSemantics {
	const payload = input.payload ?? {};
	const timeout = resolveRuntimeApprovalTimeout({
		status: input.status,
		expiresAt: input.expiresAt,
		now: input.now,
	});
	const intent = detectApprovalReviewIntent({
		actionType: input.actionType,
		payload,
	});
	const outcome = approvalReviewOutcome({ status: input.status, timeout });
	const state =
		input.status === "pending" && !timeout.expired
			? "requires_decision"
			: timeout.expired ||
				  input.status === "cancelled" ||
				  input.status === "expired"
				? "closed"
				: outcome
					? "resolved"
					: "closed";
	const summary =
		stringFrom(input.description) ??
		stringFrom(payload.requestPreview) ??
		stringFrom(payload.title) ??
		stringFrom(payload.name) ??
		input.actionType;
	return {
		intent,
		state,
		decisionMode:
			state === "requires_decision" ? "approve_or_reject" : "no_action",
		outcome,
		safetyDefault: "deny_on_timeout",
		summary: boundedText(summary),
		operatorQuestion:
			input.actionType === "payment_budget_override"
				? "Have you raised the matching Payments budget policy? Approving this request alone does not authorize spend."
				: approvalReviewQuestion(intent),
		timeout,
		evidenceRefs: approvalReviewEvidenceRefs({
			id: input.id,
			payload,
			tediId: input.tediId,
			workflowId: input.workflowId,
		}),
		interaction: browserTakeoverInteraction(payload),
	};
}

export interface AutoApprovalDecision {
	autoApprove: boolean;
	reason: string;
	source?: "policy" | "session" | null;
	ruleId?: string;
}

export interface StandingApprovalRule {
	id: string;
	organizationId: string;
	actionKind: string;
	toolSlug: string | null;
	verb: string | null;
	enabled: boolean;
	decision: string;
}

type AutoApprovalInput =
	| ({ kind: "autonomy" } & Parameters<typeof decideAutonomousAction>[0])
	| ({ kind: "kernel_write" } & Parameters<typeof decideKernelWriteApproval>[0])
	| {
			kind: "standing_rule";
			organizationId: string;
			actionType: string;
			payloadKind: unknown;
			riskTier: unknown;
			declaredClass: unknown;
			toolSlug: string | null;
			verb: string | null;
			forbiddenName: boolean;
			rules: readonly StandingApprovalRule[];
	  }
	| {
			kind: "learned_class";
			classId: string;
			autoApproveClasses: readonly string[];
			ready: boolean;
	  }
	| { kind: "gateway"; ruleId: string; reason: string; eligible: boolean }
	| {
			kind: "platform";
			toolName: string;
			endpoint: string | null;
			policy: Pick<
				KernelGovernancePolicy,
				"platformAutonomy" | "autoApproval" | "autonomy"
			>;
			classId: string;
	  };

/** The sole automatic-approval decision. Adapters supply verified facts and persist its reason. */
export function decideAutoApproval(
	input: AutoApprovalInput & {
		sensitiveData?: "clear" | "latched" | "unavailable";
	},
): AutoApprovalDecision {
	if (input.sensitiveData && input.sensitiveData !== "clear")
		return {
			autoApprove: false,
			reason: `sensitive_data_latch:auto_approval${input.sensitiveData === "unavailable" ? "_unknown" : ""}`,
		};
	if (input.kind === "gateway")
		return {
			autoApprove: input.eligible,
			reason: input.reason,
			ruleId: input.ruleId,
		};
	if (input.kind === "learned_class")
		return {
			autoApprove:
				input.ready && input.autoApproveClasses.includes(input.classId),
			reason: `learned class ${input.classId}`,
			ruleId: `learned:${input.classId}`,
		};
	if (input.kind === "standing_rule") {
		const deny = { autoApprove: false, reason: "no eligible standing rule" };
		const declared = parseDeclaredToolClass(input.declaredClass);
		if (
			(declared && !declaredAutoApproval(declared).eligible) ||
			input.forbiddenName ||
			input.riskTier === "high"
		)
			return deny;
		if (
			input.actionType === "home.tool_write" &&
			(input.riskTier !== "low" ||
				!input.toolSlug ||
				!input.verb ||
				!["home_tool_write", "repo_commit_write"].includes(
					String(input.payloadKind),
				))
		)
			return deny;
		const rule = input.rules.find(
			(rule) =>
				rule.enabled &&
				rule.decision === "approve" &&
				rule.organizationId === input.organizationId &&
				rule.actionKind === input.actionType &&
				(input.actionType !== "home.tool_write" ||
					Boolean(rule.toolSlug && rule.verb)) &&
				(rule.toolSlug == null || rule.toolSlug === input.toolSlug) &&
				(rule.verb == null || rule.verb === input.verb),
		);
		return rule
			? {
					autoApprove: true,
					reason: `auto-approved by rule ${rule.id}`,
					ruleId: rule.id,
				}
			: deny;
	}
	if (input.kind === "platform") {
		const operation = platformAutonomousOperation(
			input.toolName,
			input.endpoint,
			input.policy.autoApproval ?? null,
		);
		const ask = input.policy.autonomy?.askForClasses;
		return operation &&
			input.policy.platformAutonomy !== false &&
			!ask?.includes("*") &&
			!ask?.includes(input.classId)
			? {
					autoApprove: true,
					reason: `${operation.label} run without approval (platform default)`,
					ruleId: operation.id,
					source: "policy",
				}
			: { autoApprove: false, reason: "platform operation requires approval" };
	}
	if (input.kind === "autonomy") {
		const reserved = humanReservedActionClasses(input.content);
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
		if (input.risk !== "low" && input.risk !== "medium")
			return {
				autoApprove: false,
				reason: `${input.risk} risk requires human approval`,
			};
		return input.policy?.version === 1 && input.policy.maxRisk === "medium"
			? { autoApprove: true, reason: `autonomy v1: ${input.risk} risk` }
			: { autoApprove: false, reason: "no autonomy policy configured" };
	}

	const { appSlug, toolName, riskTier } = input.proposal;
	// 0. Platform-default operations (organization-autonomy.v1.json): Work items,
	//    workspace and app management, skills and schedules, run starts. Unless
	//    the organization opted out, they run at low/medium risk under its
	//    autonomy policy or the platform default; a tool whose name names a
	//    critical action is never one.
	const platformOperation =
		input.policy?.platformAutonomy === false
			? null
			: platformAutonomousOperation(
					toolName,
					null,
					input.policy?.autoApproval ?? null,
				);
	if (
		platformOperation &&
		input.policy?.writeTier?.autoApproveLowRisk !== false &&
		decideAutoApproval({
			kind: "autonomy",
			policy: input.policy?.autonomy ?? PLATFORM_DEFAULT_AUTONOMY,
			risk: riskTier,
			content: `${appSlug}:${toolName}`,
		}).autoApprove
	)
		return {
			autoApprove: true,
			source: "policy",
			reason: `${platformOperation.label} run without approval (platform default)`,
		};
	if (input.policy?.autonomy) {
		const trusted = writeToolMatchesAllowlist(
			appSlug,
			toolName,
			input.policy.writeTier?.trustedTools,
		);
		const decision = decideAutoApproval({
			kind: "autonomy",
			policy: input.policy.autonomy,
			risk: riskTier,
			content: `${appSlug}:${toolName}`,
		});
		if (!trusted || input.policy.writeTier?.autoApproveLowRisk === false)
			return {
				autoApprove: false,
				source: null,
				reason:
					"autonomy requires an enabled write-tier trusted-tool allowlist",
			};
		return {
			autoApprove: decision.autoApprove,
			source: decision.autoApprove ? "policy" : null,
			reason: decision.reason,
		};
	}
	// 1. Session-scoped pre-authorization — explicit, conversation-bounded grant.
	if (writeToolMatchesAllowlist(appSlug, toolName, input.sessionAllowlist)) {
		return {
			autoApprove: true,
			source: "session",
			reason: `session pre-authorized ${appSlug}:${toolName}`,
		};
	}
	// 2. Policy write-tier trusted-tool auto-approve (LOW RISK ONLY).
	const writeTier = input.policy?.writeTier;
	if (writeToolMatchesAllowlist(appSlug, toolName, writeTier?.trustedTools)) {
		if (writeTier?.autoApproveLowRisk === false) {
			return {
				autoApprove: false,
				source: null,
				reason:
					"trusted tool but writeTier.autoApproveLowRisk is disabled — human gate",
			};
		}
		if (riskTier !== "low") {
			return {
				autoApprove: false,
				source: null,
				reason: `trusted tool but ${riskTier}-risk write requires human approval`,
			};
		}
		return {
			autoApprove: true,
			source: "policy",
			reason: `policy-trusted low-risk write ${appSlug}:${toolName}`,
		};
	}
	// 3. FAIL-CLOSED DEFAULT.
	return {
		autoApprove: false,
		source: null,
		reason: writeTier
			? "write tool is not in the trusted-tool allowlist — human gate"
			: "no write-tier policy configured — human gate (fail-closed default)",
	};
}

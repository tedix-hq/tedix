import {
	decideAutonomousAction,
	humanReservedActionClasses,
	parseDelegationAutonomyPolicy,
	type DelegationAutonomyPolicy,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { canonicalPlatformCallable } from "./platform-namespaces";
import organizationAutonomy from "../assets/organization-autonomy.v1.json";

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
	const tool = canonicalPlatformCallable(toolName.trim().toLowerCase());
	if (!app || !tool) return false;
	const exact = `${app}:${tool}`;
	const appWild = `${app}:*`;
	const toolWild = `*:${tool}`;
	for (const raw of allowlist) {
		const entry = raw.trim().toLowerCase();
		if (!entry) continue;
		if (entry === "*" || entry === "*:*") return true;
		const separator = entry.indexOf(":");
		const canonical =
			separator < 0
				? entry
				: `${entry.slice(0, separator + 1)}${canonicalPlatformCallable(entry.slice(separator + 1))}`;
		if (canonical === exact || canonical === appWild || canonical === toolWild)
			return true;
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
		decideAutonomousAction({
			policy: input.policy?.autonomy ?? PLATFORM_DEFAULT_AUTONOMY,
			risk: riskTier,
			content: `${appSlug}:${toolName}`,
		}).autoApprove
	)
		return {
			autoResolve: true,
			source: "policy",
			reason: `${platformOperation.label} run without approval (platform default)`,
		};
	if (input.policy?.autonomy) {
		const trusted = writeToolMatchesAllowlist(
			appSlug,
			toolName,
			input.policy.writeTier?.trustedTools,
		);
		const decision = decideAutonomousAction({
			policy: input.policy.autonomy,
			risk: riskTier,
			content: `${appSlug}:${toolName}`,
		});
		if (!trusted || input.policy.writeTier?.autoApproveLowRisk === false)
			return {
				autoResolve: false,
				source: null,
				reason:
					"autonomy requires an enabled write-tier trusted-tool allowlist",
			};
		return {
			autoResolve: decision.autoApprove,
			source: decision.autoApprove ? "policy" : null,
			reason: decision.reason,
		};
	}
	// 1. Session-scoped pre-authorization — explicit, conversation-bounded grant.
	if (writeToolMatchesAllowlist(appSlug, toolName, input.sessionAllowlist)) {
		return {
			autoResolve: true,
			source: "session",
			reason: `session pre-authorized ${appSlug}:${toolName}`,
		};
	}
	// 2. Policy write-tier trusted-tool auto-approve (LOW RISK ONLY).
	const writeTier = input.policy?.writeTier;
	if (writeToolMatchesAllowlist(appSlug, toolName, writeTier?.trustedTools)) {
		if (writeTier?.autoApproveLowRisk === false) {
			return {
				autoResolve: false,
				source: null,
				reason:
					"trusted tool but writeTier.autoApproveLowRisk is disabled — human gate",
			};
		}
		if (riskTier !== "low") {
			return {
				autoResolve: false,
				source: null,
				reason: `trusted tool but ${riskTier}-risk write requires human approval`,
			};
		}
		return {
			autoResolve: true,
			source: "policy",
			reason: `policy-trusted low-risk write ${appSlug}:${toolName}`,
		};
	}
	// 3. FAIL-CLOSED DEFAULT.
	return {
		autoResolve: false,
		source: null,
		reason: writeTier
			? "write tool is not in the trusted-tool allowlist — human gate"
			: "no write-tier policy configured — human gate (fail-closed default)",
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

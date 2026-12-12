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

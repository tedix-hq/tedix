import { readTediEndpointCeiling } from "../tedi-tool-ceiling";

const CALLER_AUTH_TYPES = [
	"user",
	"m2m",
	"tedi",
	"service",
	"apiKey",
	"oauth",
	"external_agent",
	"anonymous",
] as const;

export type CallerAuthType = (typeof CALLER_AUTH_TYPES)[number];

export type DelegationMode =
	| "agent"
	| "human_to_tedi"
	| "machine_to_machine"
	| "kernel"
	| CallerAuthType;

export interface CallerIdentity {
	authType: CallerAuthType;
	/** Unverified diagnostic labels; never used for authorization. */
	clientComponent?: string;
	cliVersion?: string;
	userId?: string;
	organizationId?: string;
	email?: string;
	clientId?: string;
	/** Revision accepted by the gateway's live human consent check. */
	humanMcpConsentRevision?: string;
	humanMcpConsentResourceId?: string;
	/**
	 * Server-verified tool profile from the human consent grant: when a list is
	 * present, only these tool ids are visible and callable. Never parsed from
	 * a client-provided header on public ingress.
	 */
	allowedTools?: string[] | null;
	tediId?: string;
	externalAgentPrincipalId?: string;
	externalAgentSessionId?: string;
	externalAgentClientRecordId?: string;
	externalAgentRequestStartedAt?: string;
	/** Verified AIH resource from the authenticated ingress, absent for federation. */
	externalAgentMcpServerId?: string;
	/** Organization-wide fence presence returned by trusted session auth. */
	tenantPolicyFenced?: boolean;
	externalAgentHarness?: string;
	externalAgentModel?: string;
	/**
	 * Owner-host Agent-Session verified for one Code Mode execution (the `code`
	 * tool's `agentSessionId`). Human OAuth callers only; never parsed from a
	 * request header. apps/api re-validates it on every forwarded call.
	 */
	ownerHostSessionId?: string;
	/** The verified owner-host session's principal, harness and model. */
	ownerHostPrincipalId?: string;
	ownerHostHarness?: string;
	ownerHostModel?: string;
	credentialMode?: string;
	scopes?: string[];
	/** Exact endpoint ceiling derived from live tedi policy, never client input. */
	mcpEndpoints?: string[];
	requestRunId?: string;
	requestRootRunId?: string;
	requestWorkItemId?: string;
	skillRunId?: string;
	skillRunCreatedBy?: string;
	skillId?: string;
	/** Trusted skill-workflow execution provenance. These fields are accepted
	 * only from the post-auth service-binding rewrite in apps/mcp/src/index.ts. */
	workflowStepId?: string;
	workflowStepName?: string;
	workflowStepCount?: number;
	workflowStepAttempt?: number;
	workflowExecutionEpoch?: number;
	workflowCallId?: string;
	workflowIdempotencyKey?: string;
	forceCodeMode?: boolean;
	/** Server-verified current grant; never parsed from client-provided headers. */
	verifiedMultiOrgOrganizations?: Array<{
		organizationId: string;
		descopeTenantId: string;
		gatewaySlug: string;
	}>;
	/** Selected request routing target. This carries no additional authority. */
	connectDefaultOrganization?: { organizationId: string; gatewaySlug: string };
	/**
	 * Kernel marker (audit contract): the call is a tenant
	 * control-plane action ("Home used a tool for this turn"), not a generic
	 * internal worker. Set only from the trusted service-binding auth path
	 * (apps/api kernel sends X-Tedix-Kernel; apps/mcp re-emits it as
	 * x-tedix-auth-kernel after validateAuth). `userId` stays the
	 * initiating human (acting user); `tediId` stays absent — no fake tedi
	 * identity.
	 */
	kernel?: boolean;
	/** Human authority restricted to an approved Work interaction response. */
	approvedWorkResponderUserId?: string;
	approvedFactoryRequestId?: string;
	/**
	 * Initiating member of an approved Home write retried with the tenant
	 * credential. Matches the Home approval receipt only; never selects a
	 * credential or grants any other authority.
	 */
	approvedHomeUserId?: string;
	/**
	 * Set for one dispatch after MCP verified the Home approval receipt for that
	 * exact call; never parsed from a header. Lets the API hop carry the scopes
	 * the approved tool itself requires.
	 */
	homeApprovedCall?: boolean;
	/** Active approver from this dispatch's consumed exact-call receipt. */
	approvedToolUserId?: string;
	/** Creator from this call's consumed receipt; never an authenticated session. */
	approvedHomeAgentPrincipalId?: string;
}

/**
 * Groups Code Mode analytics events (list, exec, rpc) into one agent session.
 * The 2026 MCP protocol has no session header, so use the verified external
 * Agent-Session, then the request's root run, then the OAuth client. A client
 * key spans many sessions; readers split it by idle gaps.
 */
export function codeModeAnalyticsSessionId(
	identity: CallerIdentity | undefined,
): string | undefined {
	if (identity?.externalAgentSessionId)
		return `agent:${identity.externalAgentSessionId}`;
	const runId = identity?.requestRootRunId ?? identity?.requestRunId;
	if (runId) return `run:${runId}`;
	if (identity?.clientId) return `client:${identity.clientId}`;
	return undefined;
}

export function shouldBypassCodeModeForCaller(
	caller:
		| Pick<CallerIdentity, "authType" | "credentialMode" | "forceCodeMode">
		| undefined,
	requestedToolName?: string,
	configuredTools: ReadonlyArray<{
		toolId: string;
		enabled?: boolean | null;
		config?: Record<string, unknown> | null;
	}> = [],
): boolean {
	if (caller?.forceCodeMode) return false;
	if (
		!caller ||
		![
			"user",
			"m2m",
			"tedi",
			"service",
			"apiKey",
			"oauth",
			"external_agent",
		].includes(caller.authType)
	)
		return false;
	const isProgrammaticCaller =
		caller?.authType === "service" || caller?.credentialMode === "aih-m2m";
	if (!isProgrammaticCaller) {
		if (!caller || caller.authType === "anonymous" || !requestedToolName)
			return false;
		const matches = configuredTools.filter(
			(tool) => tool.toolId === requestedToolName,
		);
		return (
			requestedToolName !== "code" &&
			matches.length === 1 &&
			matches[0]?.enabled === true &&
			matches[0]?.config?.nativeDirect === true
		);
	}

	// Programmatic callers should only bypass the compact Code Mode surface when
	// they are making a known direct tool call. Session init/tools/list on large
	// aggregate apps must stay compact, and outer Code Mode tools must stay
	// routable even when the caller arrived through a service-binding bridge.
	if (!requestedToolName) return false;
	return requestedToolName !== "code";
}

/**
 * True when a direct tool call reaches only the Home/kernel surface, so the
 * aggregate-app and tedi fan-out (a multi-second catalog build) can be skipped.
 * `home__*`/`kernel__*` tools are mounted from the Home surface, never from the
 * aggregate. Programmatic callers may call any of them directly; a signed-in
 * human's compact Code Mode surface exposes only the session-native `ask`, so
 * that is the one human direct call that skips the fan-out.
 */
export function isDirectHomeKernelCall(
	caller:
		| Pick<CallerIdentity, "authType" | "credentialMode" | "forceCodeMode">
		| undefined,
	requestedToolName: string | undefined,
): boolean {
	if (!requestedToolName) return false;
	if (
		requestedToolName !== "ask" &&
		!requestedToolName.startsWith("home__") &&
		!requestedToolName.startsWith("kernel__")
	)
		return false;
	if (shouldBypassCodeModeForCaller(caller, requestedToolName)) return true;
	return (
		requestedToolName === "ask" &&
		!!caller &&
		!caller.forceCodeMode &&
		caller.authType !== "anonymous"
	);
}

export interface NormalizedCallerIdentity {
	authType: CallerAuthType;
	actorId: string;
	actorType:
		| "user"
		| "service"
		| "tedi"
		| "m2m"
		| "external_agent"
		| "anonymous"
		| "kernel";
	delegationMode: DelegationMode;
	subjectUserId?: string;
	agentTediId?: string;
	externalAgentPrincipalId?: string;
	externalAgentSessionId?: string;
	externalAgentClientRecordId?: string;
	externalAgentHarness?: string;
	externalAgentModel?: string;
	oauthClientId?: string;
	organizationId?: string;
	email?: string;
	grantedScopeCount: number;
	scopes: string[];
	skillRunId?: string;
	skillRunCreatedBy?: string;
	skillId?: string;
	workflowStepId?: string;
	workflowStepName?: string;
	workflowStepCount?: number;
	workflowStepAttempt?: number;
	workflowExecutionEpoch?: number;
	workflowCallId?: string;
	workflowIdempotencyKey?: string;
	forceCodeMode?: boolean;
}

function resolveDelegationMode(caller: CallerIdentity): DelegationMode {
	if (caller.authType === "tedi") return "agent";
	if (caller.authType === "oauth" && caller.tediId) return "human_to_tedi";
	if (caller.authType === "m2m") return "machine_to_machine";
	if (caller.authType === "external_agent") return "machine_to_machine";
	if (caller.authType === "service" && caller.kernel) {
		return "kernel";
	}
	return caller.authType;
}

function resolveActor(caller: CallerIdentity): {
	actorId: string;
	actorType: NormalizedCallerIdentity["actorType"];
} {
	if (caller.authType === "tedi") {
		return {
			actorId: caller.tediId ?? caller.userId ?? caller.clientId ?? "tedi",
			actorType: "tedi",
		};
	}

	if (caller.authType === "m2m") {
		return {
			actorId: caller.userId ?? caller.clientId ?? "m2m",
			actorType: "m2m",
		};
	}

	if (caller.authType === "external_agent") {
		return {
			actorId: caller.externalAgentPrincipalId ?? "external_agent",
			actorType: "external_agent",
		};
	}

	if (caller.authType === "service") {
		if (caller.kernel) {
			// Tenant control-plane actor (kernel). actorId stays the acting
			// human when present — "Home acted for this user" — and falls back to
			// the literal kernel actor when no human initiated the turn.
			return {
				actorId: caller.userId ?? "kernel",
				actorType: "kernel",
			};
		}
		return {
			actorId: caller.userId ?? caller.clientId ?? "service",
			actorType: "service",
		};
	}

	if (caller.authType === "anonymous") {
		return { actorId: "anonymous", actorType: "anonymous" };
	}

	return {
		actorId: caller.userId ?? caller.clientId ?? "user",
		actorType: "user",
	};
}

/**
 * Sign-in subject of the member a call acts for: a person signed in directly,
 * or Home acting for the person who sent the turn. Tedis, clients, API keys
 * and external agents act for no member, so member credit caps do not apply.
 */
export function actingMemberSubject(
	caller: CallerIdentity | undefined,
): string | undefined {
	if (!caller?.userId) return undefined;
	// Home is bound to the person's primary tedi yet still acts for that person.
	if (caller.authType === "service")
		return caller.kernel ? caller.userId : undefined;
	return (caller.authType === "user" || caller.authType === "oauth") &&
		!caller.tediId
		? caller.userId
		: undefined;
}

export function normalizeCallerIdentity(
	caller: CallerIdentity,
): NormalizedCallerIdentity {
	const actor = resolveActor(caller);
	const scopes = caller.scopes ?? [];
	return {
		authType: caller.authType,
		...actor,
		delegationMode: resolveDelegationMode(caller),
		subjectUserId: caller.authType === "tedi" ? undefined : caller.userId,
		agentTediId: caller.tediId,
		externalAgentPrincipalId: caller.externalAgentPrincipalId,
		externalAgentSessionId: caller.externalAgentSessionId,
		externalAgentClientRecordId: caller.externalAgentClientRecordId,
		externalAgentHarness: caller.externalAgentHarness,
		externalAgentModel: caller.externalAgentModel,
		oauthClientId: caller.clientId,
		organizationId: caller.organizationId,
		email: caller.email,
		grantedScopeCount: scopes.length,
		scopes,
		skillRunId: caller.skillRunId,
		skillRunCreatedBy: caller.skillRunCreatedBy,
		skillId: caller.skillId,
		workflowStepId: caller.workflowStepId,
		workflowStepName: caller.workflowStepName,
		workflowStepCount: caller.workflowStepCount,
		workflowStepAttempt: caller.workflowStepAttempt,
		workflowExecutionEpoch: caller.workflowExecutionEpoch,
		workflowCallId: caller.workflowCallId,
		workflowIdempotencyKey: caller.workflowIdempotencyKey,
		forceCodeMode: caller.forceCodeMode,
	};
}

export function buildCallerAuditMetadata(
	caller: CallerIdentity | undefined,
): Record<string, string | number | boolean> | undefined {
	if (!caller) return undefined;

	const normalized = normalizeCallerIdentity(caller);
	const metadata: Record<string, string | number | boolean> = {
		delegationMode: normalized.delegationMode,
		grantedScopeCount: normalized.grantedScopeCount,
	};
	if (normalized.agentTediId) metadata.agentTediId = normalized.agentTediId;
	if (normalized.externalAgentPrincipalId) {
		metadata.externalAgentPrincipalId = normalized.externalAgentPrincipalId;
	}
	if (normalized.externalAgentSessionId) {
		metadata.externalAgentSessionId = normalized.externalAgentSessionId;
	}
	if (normalized.externalAgentClientRecordId) {
		metadata.externalAgentClientRecordId =
			normalized.externalAgentClientRecordId;
	}
	if (caller.externalAgentRequestStartedAt) {
		metadata.externalAgentRequestStartedAt =
			caller.externalAgentRequestStartedAt;
	}
	if (normalized.externalAgentHarness) {
		metadata.externalAgentHarness = normalized.externalAgentHarness;
	}
	if (normalized.externalAgentModel) {
		metadata.externalAgentModel = normalized.externalAgentModel;
	}
	if (normalized.subjectUserId) {
		metadata.subjectUserId = normalized.subjectUserId;
	}
	if (normalized.oauthClientId) {
		metadata.oauthClientId = normalized.oauthClientId;
	}
	if (caller.credentialMode) metadata.credentialMode = caller.credentialMode;
	// The grant is the human's (actorType stays user); the session names the
	// agent host acting under it.
	if (caller.ownerHostSessionId) {
		metadata.ownerHostSessionId = caller.ownerHostSessionId;
		if (caller.ownerHostPrincipalId)
			metadata.ownerHostPrincipalId = caller.ownerHostPrincipalId;
		if (caller.ownerHostHarness)
			metadata.ownerHostHarness = caller.ownerHostHarness;
		if (caller.ownerHostModel) metadata.ownerHostModel = caller.ownerHostModel;
	}
	// Verified delegation provenance from the signed token claims (trusted
	// x-tedix-auth-* headers only), so a row traces to its run and Work Item.
	if (caller.requestRunId) metadata.requestRunId = caller.requestRunId;
	if (caller.requestRootRunId) {
		metadata.requestRootRunId = caller.requestRootRunId;
	}
	if (caller.requestWorkItemId) {
		metadata.requestWorkItemId = caller.requestWorkItemId;
	}
	if (normalized.skillRunId) metadata.skillRunId = normalized.skillRunId;
	if (normalized.skillId) metadata.skillId = normalized.skillId;
	if (normalized.workflowStepId) {
		metadata.workflowStepId = normalized.workflowStepId;
	}
	if (normalized.workflowStepName) {
		metadata.workflowStepName = normalized.workflowStepName;
	}
	if (normalized.workflowStepCount !== undefined) {
		metadata.workflowStepCount = normalized.workflowStepCount;
	}
	if (normalized.workflowStepAttempt !== undefined) {
		metadata.workflowStepAttempt = normalized.workflowStepAttempt;
	}
	if (normalized.workflowExecutionEpoch !== undefined) {
		metadata.workflowExecutionEpoch = normalized.workflowExecutionEpoch;
	}
	if (normalized.workflowCallId) {
		metadata.workflowCallId = normalized.workflowCallId;
	}
	if (normalized.workflowIdempotencyKey) {
		metadata.workflowIdempotencyKey = normalized.workflowIdempotencyKey;
	}

	return metadata;
}

/**
 * The grant's tool profile, stamped by the edge as JSON after stripping client
 * headers. Absent means unrestricted; a malformed value parses as an empty
 * profile so a bad header can only narrow, never widen.
 */
function readAllowedToolsHeader(raw: string | null): string[] | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		return Array.isArray(value) &&
			value.length <= 200 &&
			value.every(
				(item) =>
					typeof item === "string" && item.length > 0 && item.length <= 256,
			)
			? value
			: [];
	} catch {
		return [];
	}
}

export function extractCallerIdentity(
	request: Request,
): CallerIdentity | undefined {
	const authTypeHeader = request.headers.get("x-tedix-auth-type");
	const authType = CALLER_AUTH_TYPES.find((type) => type === authTypeHeader);
	if (!authType) return undefined;
	const trustedWorkflowHeaders = authType === "service";
	const parsePositiveIntegerHeader = (name: string): number | undefined => {
		const raw = request.headers.get(name);
		if (!raw || !/^[1-9]\d{0,14}$/.test(raw)) return undefined;
		const value = Number(raw);
		return Number.isSafeInteger(value) && value > 0 ? value : undefined;
	};
	const parseNonNegativeIntegerHeader = (name: string): number | undefined => {
		const raw = request.headers.get(name);
		if (!raw || !/^(?:0|[1-9]\d{0,14})$/.test(raw)) return undefined;
		const value = Number(raw);
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	};
	const tokenHeader = (name: string): string | undefined => {
		const raw = request.headers.get(name);
		return raw && raw.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(raw)
			? raw
			: undefined;
	};
	const decodeHeader = (name: string): string | undefined => {
		const raw = request.headers.get(name);
		if (!raw || raw.length > 2_048) return undefined;
		try {
			const value = decodeURIComponent(raw);
			const hasControlCharacter = [...value].some((character) => {
				const code = character.charCodeAt(0);
				return code <= 31 || code === 127;
			});
			return value.length <= 512 && !hasControlCharacter ? value : undefined;
		} catch {
			return undefined;
		}
	};
	const tenantPolicyFenced = request.headers.get(
		"x-tedix-auth-tenant-policy-fenced",
	);
	return {
		authType,
		tenantPolicyFenced:
			tenantPolicyFenced === "true" || tenantPolicyFenced === "false"
				? tenantPolicyFenced === "true"
				: undefined,
		clientComponent: tokenHeader("x-tedix-component"),
		cliVersion: tokenHeader("x-tedix-cli-version"),
		userId: request.headers.get("x-tedix-auth-user-id") ?? undefined,
		organizationId: request.headers.get("x-tedix-auth-org-id") ?? undefined,
		email: request.headers.get("x-tedix-auth-email") ?? undefined,
		tediId: request.headers.get("x-tedix-auth-tedi-id") ?? undefined,
		mcpEndpoints: readTediEndpointCeiling(
			request.headers.get("x-tedix-auth-mcp-endpoints"),
		),
		externalAgentPrincipalId:
			request.headers.get("x-tedix-auth-external-principal-id") ?? undefined,
		externalAgentSessionId:
			request.headers.get("x-tedix-auth-external-session-id") ?? undefined,
		externalAgentClientRecordId:
			request.headers.get("x-tedix-auth-external-client-record-id") ??
			undefined,
		externalAgentRequestStartedAt:
			request.headers.get("x-tedix-auth-external-request-started-at") ??
			undefined,
		externalAgentMcpServerId:
			request.headers.get("x-tedix-auth-external-mcp-server-id") ?? undefined,
		externalAgentHarness:
			request.headers.get("x-tedix-auth-external-harness") ?? undefined,
		externalAgentModel:
			request.headers.get("x-tedix-auth-external-model") ?? undefined,
		clientId: request.headers.get("x-tedix-auth-client-id") ?? undefined,
		humanMcpConsentRevision: tokenHeader("x-tedix-auth-consent-revision"),
		humanMcpConsentResourceId: tokenHeader("x-tedix-auth-consent-resource-id"),
		allowedTools: readAllowedToolsHeader(
			request.headers.get("x-tedix-auth-allowed-tools"),
		),
		requestRunId: tokenHeader("x-tedix-auth-request-run-id"),
		requestRootRunId: tokenHeader("x-tedix-auth-request-root-run-id"),
		requestWorkItemId: tokenHeader("x-tedix-auth-request-work-item-id"),
		credentialMode:
			request.headers.get("x-tedix-auth-credential-mode") ?? undefined,
		scopes: (request.headers.get("x-tedix-auth-scopes") ?? "")
			.split(" ")
			.filter(Boolean),
		// Skill workflow run identity (set by skill-runtime; preserved through
		// the service-binding header rewrite in apps/mcp/src/index.ts).
		skillRunId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-skill-run-id")
			: undefined,
		// Run-starter identity for operator-consent attestation. Set by the skill-runtime bridge from the run row's
		// createdBy; trusted for the same reason skillRunId is — these headers
		// only exist on the service-binding hop.
		skillRunCreatedBy: trustedWorkflowHeaders
			? tokenHeader("x-tedix-run-created-by")
			: undefined,
		skillId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-skill-id")
			: undefined,
		workflowStepId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-step-id")
			: undefined,
		workflowStepName: trustedWorkflowHeaders
			? decodeHeader("x-tedix-workflow-step-name")
			: undefined,
		workflowStepCount: trustedWorkflowHeaders
			? parsePositiveIntegerHeader("x-tedix-workflow-step-count")
			: undefined,
		workflowStepAttempt: trustedWorkflowHeaders
			? parsePositiveIntegerHeader("x-tedix-workflow-step-attempt")
			: undefined,
		workflowExecutionEpoch: trustedWorkflowHeaders
			? parseNonNegativeIntegerHeader("x-tedix-workflow-execution-epoch")
			: undefined,
		workflowCallId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-call-id")
			: undefined,
		workflowIdempotencyKey: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-idempotency-key")
			: undefined,
		forceCodeMode:
			request.headers.get("x-tedix-code-mode")?.toLowerCase() === "force",
		// Tenant control-plane marker (kernel). Only the post-auth
		// service-binding rewrite in index.ts can set this header (the
		// x-tedix-auth-* namespace is stripped from all incoming MCP requests).
		kernel: request.headers.get("x-tedix-auth-kernel") === "true" || undefined,
		approvedFactoryRequestId:
			request.headers.get("x-tedix-auth-approved-factory-request") ?? undefined,
		approvedWorkResponderUserId:
			request.headers.get("x-tedix-auth-approved-work-responder") ?? undefined,
		approvedHomeUserId:
			request.headers.get("x-tedix-auth-approved-home-user") ?? undefined,
	};
}

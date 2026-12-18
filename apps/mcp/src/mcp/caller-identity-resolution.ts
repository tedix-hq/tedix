import type { CallerAuthType, CallerIdentity } from "./caller-identity";

export type DelegationMode =
	| "agent"
	| "human_to_tedi"
	| "machine_to_machine"
	| "kernel"
	| CallerAuthType;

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

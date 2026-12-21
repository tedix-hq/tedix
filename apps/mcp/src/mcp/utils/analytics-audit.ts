import { getApiClient } from "../../lib/api-client";
import type { CallerIdentity } from "../caller-identity";
import { normalizeCallerIdentity } from "../caller-identity-resolution";
import type { McpEvent } from "./analytics";
import { enqueueMcpAuditEvent } from "./audit-batch";

type AuditActorType =
	| "user"
	| "service"
	| "tedi"
	| "m2m"
	| "external_agent"
	| "anonymous"
	| "kernel";

function getAuditActor(event: McpEvent): {
	actorId: string;
	actorType: AuditActorType;
} {
	if (event.authType === "tedi") {
		const normalized = normalizeCallerIdentity(event as CallerIdentity);
		return { actorId: normalized.actorId, actorType: normalized.actorType };
	}

	if (event.authType === "m2m") {
		return {
			actorId: event.userId ?? event.clientId ?? "m2m",
			actorType: "m2m",
		};
	}

	if (event.authType === "external_agent") {
		return {
			actorId:
				typeof event.metadata?.externalAgentPrincipalId === "string"
					? event.metadata.externalAgentPrincipalId
					: "external_agent",
			actorType: "external_agent",
		};
	}

	if (event.authType === "service") {
		// Kernel calls carry delegationMode "kernel" in the caller
		// metadata (built by buildCallerAuditMetadata from the normalized
		// identity). They audit as the tenant control-plane actor — actorId is
		// the initiating human when present (audit contract).
		if (event.metadata?.delegationMode === "kernel") {
			return {
				actorId: event.userId ?? "kernel",
				actorType: "kernel",
			};
		}
		return {
			actorId: event.userId ?? event.clientId ?? "service",
			actorType: "service",
		};
	}

	if (event.authType === "apiKey") {
		return {
			actorId: event.userId ?? event.clientId ?? "api_key",
			actorType: "m2m",
		};
	}

	if (event.userId) {
		return { actorId: event.userId, actorType: "user" };
	}

	return { actorId: event.clientId ?? "anonymous", actorType: "anonymous" };
}

export async function writeAuditEventViaApi(
	env: CloudflareEnv,
	event: McpEvent,
): Promise<void> {
	if (!event.organizationId || !event.appId) return;

	const externalAgentPrincipalId =
		typeof event.metadata?.externalAgentPrincipalId === "string"
			? event.metadata.externalAgentPrincipalId
			: null;
	const externalAgentSessionId =
		typeof event.metadata?.externalAgentSessionId === "string"
			? event.metadata.externalAgentSessionId
			: null;
	const externalAgentClientRecordId =
		typeof event.metadata?.externalAgentClientRecordId === "string"
			? event.metadata.externalAgentClientRecordId
			: null;
	const client = getApiClient({
		serviceFetch: env.API_SERVICE,
		orgId: event.organizationId,
		...(externalAgentPrincipalId &&
		externalAgentSessionId &&
		externalAgentClientRecordId
			? {
					externalAgent: {
						principalId: externalAgentPrincipalId,
						sessionId: externalAgentSessionId,
						clientRecordId: externalAgentClientRecordId,
					},
				}
			: {}),
	});

	const actionPrefix =
		event.eventType === "access_denied"
			? "mcp.access"
			: event.eventType === "prompt_get"
				? "mcp.prompt"
				: event.eventType === "code_exec"
					? "mcp.code"
					: event.eventType === "resource_read"
						? "mcp.resource"
						: "mcp.tool";
	const actionVerb =
		event.eventType === "access_denied"
			? "denied"
			: event.eventType === "resource_read"
				? event.success === false
					? "error"
					: "read"
				: event.success
					? "execute"
					: "error";
	const resourceId =
		event.toolName ??
		String(
			event.metadata?.resourceUri ??
				event.metadata?.skillId ??
				event.metadata?.widgetKey ??
				event.eventType,
		);
	const actor = getAuditActor(event);
	const auditEvent = {
		organizationId: event.organizationId!,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: `${actionPrefix}.${actionVerb}`,
		resourceType:
			event.eventType === "access_denied"
				? "mcp_request"
				: event.eventType === "prompt_get"
					? "mcp_prompt"
					: event.eventType === "resource_read"
						? "mcp_resource"
						: "mcp_tool",
		resourceId,
		metadata: {
			appId: event.appId,
			...(event.sessionId && { sessionId: event.sessionId }),
			...(event.durationMs !== undefined && { durationMs: event.durationMs }),
			...(event.traceId && { traceId: event.traceId }),
			...(event.executionId && { executionId: event.executionId }),
			...(event.tediId && { tediId: event.tediId }),
			...(event.errorCode && { errorCode: event.errorCode }),
			...(event.clientId && { clientId: event.clientId }),
			...event.metadata,
		},
	};
	if (event.eventType === "access_denied")
		await client.audit.createEvent(auditEvent);
	else
		await enqueueMcpAuditEvent(env.API_SERVICE, event.organizationId, {
			...auditEvent,
			occurredAt: event.timestamp,
		});
	if (
		event.authType === "external_agent" &&
		externalAgentPrincipalId &&
		externalAgentSessionId &&
		externalAgentClientRecordId
	) {
		// A trace or Code Mode execution can call the same tool many times; each
		// call needs its own receipt key, or a later call with a different outcome
		// collides with the first receipt and is refused.
		const targetBase = event.executionId ?? event.traceId ?? event.timestamp;
		const targetId =
			`${targetBase}:${crypto.randomUUID()}:${event.eventType}:${resourceId}`.slice(
				0,
				500,
			);
		await client.externalAgentIdentity.recordVerifiedMcpExecution({
			organizationId: event.organizationId,
			principalId: externalAgentPrincipalId,
			sessionId: externalAgentSessionId,
			clientRecordId: externalAgentClientRecordId,
			targetId,
			occurredAt: event.timestamp,
			requestStartedAt:
				typeof event.metadata?.externalAgentRequestStartedAt === "string"
					? event.metadata.externalAgentRequestStartedAt
					: undefined,
			metadata: {
				appId: event.appId,
				eventType: event.eventType,
				resourceId,
				success: event.success !== false,
				...(event.traceId && { traceId: event.traceId }),
				...(event.executionId && { executionId: event.executionId }),
			},
		});
	}
}

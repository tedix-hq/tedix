import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	CONNECTION_ACCOUNT_RESOURCE,
	CONNECTION_ACCOUNT_USED,
	connectionAccountAuditKey,
} from "@tedix/api-contract/utils/connection-account-audit";
import { getApiClient } from "../lib/api-client";
import { contentFreeMcpException, createMcpLogger } from "../log";
import { normalizeCallerIdentity } from "./caller-identity-resolution";
import type { ToolExecutionContext } from "./handler-types";

const log = createMcpLogger("mcp.connection_account");

/** Record an observed provider response, using the vault's resolved owner. */
export async function auditConnectionAccountUse(
	context: ToolExecutionContext<ToolConfig>,
	credential: SelectedConnectionCredential,
	providerHost: string,
	response: number | "mcp_result" | "mcp_error" | "mcp_input_required",
): Promise<void> {
	const caller = context.callerIdentity;
	const organizationId = context.app.organizationId;
	if (
		!caller ||
		!organizationId ||
		credential.organizationId !== organizationId
	)
		return;

	const ownerUserId =
		credential.scope === "user" ? credential.userId : undefined;
	const sessionId = caller.externalAgentSessionId ?? caller.ownerHostSessionId;
	const principalId =
		caller.externalAgentPrincipalId ?? caller.ownerHostPrincipalId;
	const { actorId, actorType } = normalizeCallerIdentity(caller);
	try {
		await getApiClient({
			serviceFetch: context.env.API_SERVICE,
			orgId: organizationId,
		}).audit.createEvent({
			organizationId,
			actorId,
			actorType,
			action: CONNECTION_ACCOUNT_USED,
			resourceType: CONNECTION_ACCOUNT_RESOURCE,
			resourceId: connectionAccountAuditKey({ ...credential, ownerUserId }),
			metadata: {
				traceId: context.traceId,
				requestId: context.requestId,
				executionId: context.executionId,
				toolId: context.toolId,
				callerType: caller.authType,
				credentialMode: caller.credentialMode,
				clientId: caller.clientId,
				consentRevision: caller.humanMcpConsentRevision,
				consentResourceId: caller.humanMcpConsentResourceId,
				principalId,
				sessionId,
				agentClientRecordId: caller.externalAgentClientRecordId,
				tediId: caller.tediId,
				skillRunId: caller.skillRunId,
				credentialOwnerClass:
					credential.scope === "tenant" ? "organization" : "personal",
				providerId: credential.providerId,
				providerHost,
				...(typeof response === "number"
					? { providerStatus: response }
					: { providerOutcome: response }),
			},
		});
	} catch (error) {
		// The provider call has already happened. An audit outage must not replay it.
		log.warn("Could not record connected provider response", {
			event: "connection.account.audit_failed",
			organizationId,
			traceId: context.traceId,
			error: contentFreeMcpException(error),
		});
	}
}

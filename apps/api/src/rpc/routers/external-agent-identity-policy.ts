import { implement } from "@orpc/server";
import { externalAgentIdentityContract } from "@tedix/api-contract/contracts/external-agent-identity";
import type { McpServerApprovedScopes } from "@tedix/auth/aih-mcp-server";
import { extractMcpApprovedScopeNames } from "../../services/descope-mcp-server-reconcile";
import { WorkloadIdentityError } from "@tedix/auth/workload-identity";
import { ExternalAgentIdentityError } from "@tedix/db/queries/external-agent-identity/errors";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	governanceAuthorityActor,
	hasEarnedDelegationGovernanceAuthority,
} from "./earned-delegation-access";

export const identityOs = implement(
	externalAgentIdentityContract,
).$context<BaseContext>();
export const authOs = identityOs.use(withAuth);

export function requireOrganization(
	context: BaseContext,
	requested?: string,
): string {
	const organizationId =
		context.organizationId ?? context.apiKey?.organizationId;
	if (!organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization scope is required");
	}
	if (requested && requested !== organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization is out of scope");
	}
	return organizationId;
}

export function rethrowIdentityError(error: unknown): never {
	if (!(error instanceof ExternalAgentIdentityError)) throw error;
	const code =
		error.reason === "principal_not_found" ||
		error.reason === "session_not_found" ||
		error.reason === "review_not_found"
			? ErrorCodes.NOT_FOUND
			: error.reason === "wrong_org"
				? ErrorCodes.FORBIDDEN
				: ErrorCodes.CONFLICT;
	throw createError(code, error.message);
}

export function requireGovernance(context: BaseContext) {
	if (!hasEarnedDelegationGovernanceAuthority(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"External-agent principal governance requires owner/admin authority",
		);
	}
	const actor = governanceAuthorityActor(context);
	if (!actor) {
		throw createError(ErrorCodes.FORBIDDEN, "Governance actor is unavailable");
	}
	return actor;
}

export function workloadAllowedScopes(metadata: unknown): string[] {
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		return [];
	}
	const value = (metadata as Record<string, unknown>).allowedScopes;
	return Array.isArray(value)
		? value.filter((scope): scope is string => typeof scope === "string")
		: [];
}

export function rethrowWorkloadIdentityError(error: unknown): never {
	if (!(error instanceof WorkloadIdentityError)) throw error;
	throw createError(
		error.code === "unavailable"
			? ErrorCodes.SERVICE_UNAVAILABLE
			: ErrorCodes.UNAUTHORIZED,
		error.message,
	);
}

export function resolveExternalAgentMcpClientScopes(
	requestedScopes: string[],
	approvedScopes: McpServerApprovedScopes | null | undefined,
): string[] {
	const requested = [...new Set(requestedScopes)].sort();
	const approved = new Set(extractMcpApprovedScopeNames(approvedScopes));
	const unapproved = requested.filter((scope) => !approved.has(scope));
	if (unapproved.length > 0) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Requested MCP scopes are not approved by the target resource: ${unapproved.join(", ")}`,
		);
	}
	return requested;
}

export function requireGatewayVerifiedSession(
	context: BaseContext,
	input: { principalId: string; sessionId: string; clientRecordId?: string },
): string {
	const clientRecordId = context.externalAgentClientRecordId;
	if (
		context.authType !== "service-binding" ||
		context.externalAgentPrincipalId !== input.principalId ||
		context.externalAgentSessionId !== input.sessionId ||
		!clientRecordId ||
		(input.clientRecordId !== undefined &&
			clientRecordId !== input.clientRecordId)
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"External-agent lifecycle call must match the gateway-verified principal, session, and client",
		);
	}
	return clientRecordId;
}

export function requireHumanUser(context: BaseContext): void {
	if (
		context.authType !== "user" ||
		typeof context.user?.sub !== "string" ||
		context.tediId ||
		context.externalAgentPrincipalId
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Owner-host Agent-Sessions require an authenticated human user",
		);
	}
}

import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	externalAgentScopeCeiling,
	type ExternalAgentPrincipal,
	type ExternalAgentSession,
} from "@tedix/api-contract/schemas/external-agent-identity";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";
import type {
	ResolveWorkItemAuthorizationInput,
	WebsiteWorkReadToolSchema,
} from "@tedix/api-contract/schemas/mcp-governance";

export const CMS_AGENT_SCOPES = [
	"mcp:content.read",
	"mcp:content.write",
	"mcp:content.admin",
] as const;
export type CmsAgentScope = (typeof CMS_AGENT_SCOPES)[number];

export interface CmsExternalAgent {
	organizationId: string;
	principalId: string;
	sessionId: string;
	/** CMS scopes held by the token, the live session and the principal ceiling. */
	scopes: CmsAgentScope[];
}

export async function authorizeCmsWorkRead(
	apiService: Fetcher,
	agent: CmsExternalAgent,
	site: string,
	toolId: (typeof WebsiteWorkReadToolSchema.options)[number],
): Promise<boolean> {
	try {
		const input: ResolveWorkItemAuthorizationInput = {
			organizationId: agent.organizationId,
			subjectId: agent.principalId,
			appSlug: "cms",
			toolId,
			args: {},
			websiteCall: { sessionId: agent.sessionId, site, action: toolId },
		};
		const result = await callRpc<{ approved: boolean }>(
			"mcpGovernance/resolveWorkItemAuthorization",
			input,
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(apiService),
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": agent.organizationId,
				},
			},
		);
		return result.approved === true;
	} catch {
		return false;
	}
}

/** Called only on the platform-authenticated MCP hop, after edge audience validation. */
export async function resolveCmsExternalAgent(
	headers: Headers,
	bearer: string,
	options: { apiService: Fetcher; secret: string; audience: string },
): Promise<CmsExternalAgent | null> {
	const principalId = headers.get("X-Tedix-Actor-Id");
	const sessionId = headers.get("X-Tedix-Agent-Session-Id");
	if (
		headers.get("X-Tedix-Actor-Type") !== "external_agent" ||
		!principalId ||
		!sessionId
	)
		return null;

	try {
		// The gateway already matched the audience to its registered MCP resource.
		// Bind the forwarded credential to that verified hop's actor and session.
		const claims = await verifyExchangedToken(bearer, options);
		if (
			claims.sub !== `external-agent-session:${sessionId}` ||
			claims.act.sub !== `external-agent:${principalId}` ||
			claims.act.act ||
			!CMS_AGENT_SCOPES.some((scope) => claims.scopes.includes(scope))
		)
			return null;

		const identity = {
			organizationId: claims.organizationId,
			principalId,
			sessionId,
		};
		const resolved = await callRpc<{
			principal: ExternalAgentPrincipal;
			session: ExternalAgentSession;
			credentialScopes?: string[] | null;
		}>(
			"externalAgentIdentity/resolveSessionAuth",
			{ ...identity, clientRecordId: `session:${claims.jti}`, fresh: true },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(options.apiService),
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": identity.organizationId,
				},
			},
		);
		const ceiling = externalAgentScopeCeiling(resolved.principal.metadata);
		const scopes = CMS_AGENT_SCOPES.filter(
			(scope) =>
				claims.scopes.includes(scope) &&
				resolved.credentialScopes?.includes(scope) &&
				(!ceiling || ceiling.includes(scope)),
		);
		if (
			resolved.principal.id !== principalId ||
			resolved.principal.organizationId !== identity.organizationId ||
			resolved.session.id !== sessionId ||
			scopes.length === 0
		)
			return null;
		return { ...identity, scopes };
	} catch {
		return null;
	}
}

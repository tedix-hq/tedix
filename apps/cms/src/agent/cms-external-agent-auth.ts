import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	externalAgentScopeCeiling,
	type ExternalAgentPrincipal,
	type ExternalAgentSession,
} from "@tedix/api-contract/schemas/external-agent-identity";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";

export interface CmsExternalAgent {
	organizationId: string;
	principalId: string;
	sessionId: string;
}

const CONTENT_READ = "mcp:content.read";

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
			!claims.scopes.includes(CONTENT_READ)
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
		if (
			resolved.principal.id !== principalId ||
			resolved.principal.organizationId !== identity.organizationId ||
			resolved.session.id !== sessionId ||
			!resolved.credentialScopes?.includes(CONTENT_READ) ||
			(ceiling && !ceiling.includes(CONTENT_READ))
		)
			return null;
		return identity;
	} catch {
		return null;
	}
}

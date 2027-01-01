import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { externalAgentScopeCeiling } from "@tedix/api-contract/schemas/external-agent-identity";
import {
	getMcpClientId,
	normalizeAihM2mClientScopeContext,
	searchAihMcpServerClientsViaApi,
	type AihM2mClientScopeContext,
} from "./aih-m2m-client-registration";
import { gatewayChecks } from "./gateway-checks";

export interface ResolvedExternalAgentSessionAuth {
	credentialScopes?: string[] | null;
	tenantPolicyFenced?: boolean;
	/** The organization's own gateway; returned only when Connect asks. */
	connectGateway?: { slug: string; descopeTenantId: string } | null;
	principal: {
		id: string;
		organizationId: string;
		key: string;
		displayName: string;
		status: "active";
		credentialBindingType: string;
		metadata?: Record<string, unknown>;
	};
	session: {
		id: string;
		organizationId: string;
		principalId: string;
		harness: string;
		harnessVersion: string;
		modelProvider: string;
		modelId: string;
		modelVersion: string;
		identitySource: "native" | "explicit" | "derived";
		status: "active";
		creditEligible: boolean;
	};
}

const RESOLVE_SESSION_AUTH_RPC = "externalAgentIdentity/resolveSessionAuth";

class ExternalAgentSessionMismatchError extends Error {}

export async function resolveExternalAgentSessionAuth(
	env: Pick<CloudflareEnv, "GATEWAY_AUTH">,
	identity: NonNullable<AihM2mClientScopeContext["externalAgent"]>,
	clientRecordId: string,
	registeredScopes?: string[],
	fresh = false,
	connectGateway = false,
	includeTenantPolicyPresence = false,
): Promise<ResolvedExternalAgentSessionAuth & { scopes: string[] }> {
	const started = performance.now();
	const read = () =>
		callRpc<ResolvedExternalAgentSessionAuth | null>(
			RESOLVE_SESSION_AUTH_RPC,
			{
				...identity,
				clientRecordId,
				...(fresh ? { fresh: true } : {}),
				...(connectGateway ? { connectGateway: true } : {}),
				...(includeTenantPolicyPresence
					? { includeTenantPolicyPresence: true }
					: {}),
			},
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.GATEWAY_AUTH),
				// The check binds the credential, principal and session to the
				// organization in the input. A routing header would make generic
				// service authentication resolve that same organization first.
				headers: { "X-Service-Binding": "true" },
			},
		);
	const resolved = await read().catch((error: unknown) => {
		// A fast disconnect can recover on a fresh database pool. Do not repeat
		// several seconds of connect timeouts, or a definitive auth refusal.
		if (
			!(error instanceof RpcCallError) ||
			error.status !== 503 ||
			performance.now() - started >= 2_000
		)
			throw error;
		return read();
	});
	if (
		!resolved ||
		resolved.principal.id !== identity.principalId ||
		resolved.session.id !== identity.sessionId ||
		resolved.principal.organizationId !== identity.organizationId
	) {
		throw new ExternalAgentSessionMismatchError(
			"External-agent session validation returned mismatched identity",
		);
	}
	const ceiling = externalAgentScopeCeiling(resolved.principal);
	const envelope = clientRecordId.startsWith("session:")
		? (resolved.credentialScopes ?? [])
		: (registeredScopes ?? []);
	const scopes = registeredScopes
		? envelope.filter((scope) => registeredScopes.includes(scope))
		: envelope;
	return {
		...resolved,
		scopes:
			ceiling === undefined
				? scopes
				: scopes.filter((scope) => ceiling.includes(scope)),
	};
}

/**
 * Recheck authority against the provider. Return null for a mismatch and reject
 * if a lookup fails. `fresh: false` lets the API answer from its short-lived
 * registration memory (as the request's own session check does), for a lookup
 * that is revalidated afresh before the tool runs.
 */
export async function resolveFreshExternalAgentAihAuthority(
	env: CloudflareEnv,
	identity: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
		clientId: string;
		mcpServerId: string;
	},
	options: { fresh?: boolean } = {},
): Promise<{ scopes: string[] } | null> {
	if (
		![
			identity.organizationId,
			identity.principalId,
			identity.sessionId,
			identity.clientRecordId,
			identity.clientId,
			identity.mcpServerId,
		].every((value) => typeof value === "string" && value.length > 0)
	)
		return null;
	try {
		if (identity.clientRecordId.startsWith("session:")) {
			if (identity.clientId !== `external-agent:${identity.principalId}`)
				return null;
			const session = await resolveExternalAgentSessionAuth(
				{ GATEWAY_AUTH: gatewayChecks(env) },
				identity,
				identity.clientRecordId,
				undefined,
				options.fresh !== false,
			);
			return { scopes: session.scopes };
		}
		const clients = await searchAihMcpServerClientsViaApi(
			env,
			identity.mcpServerId,
			identity.clientId,
		);
		const exact = clients.filter(
			(client) =>
				client.id === identity.clientRecordId &&
				getMcpClientId(client) === identity.clientId,
		);
		if (exact.length !== 1) return null;
		const client = normalizeAihM2mClientScopeContext(exact[0]!);
		if (
			!client?.externalAgent ||
			client.externalAgent.organizationId !== identity.organizationId ||
			client.externalAgent.principalId !== identity.principalId ||
			client.externalAgent.sessionId !== identity.sessionId
		)
			return null;
		const session = await resolveExternalAgentSessionAuth(
			{ GATEWAY_AUTH: gatewayChecks(env) },
			client.externalAgent,
			identity.clientRecordId,
			client.scopes,
		);
		return { scopes: session.scopes };
	} catch (error) {
		if (
			error instanceof ExternalAgentSessionMismatchError ||
			(error instanceof RpcCallError &&
				error.path === RESOLVE_SESSION_AUTH_RPC &&
				error.status === 404)
		)
			return null;
		throw error;
	}
}

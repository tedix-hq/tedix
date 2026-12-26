import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveToolAddress } from "@tedix/mcp-shared/tool-address";

import {
	EMBEDDED_SESSION_REQUIRED_MESSAGE,
	EmbeddedHostDelegationUnavailableError,
	UNAVAILABLE_MESSAGE,
	resolveEmbeddedHostDelegation,
	toolRequiresEmbeddedSession,
} from "./embedded-host-delegation";
import { readToolConfigExtension } from "./tool-config-extensions";

import {
	buildCredentialErrorData,
	buildCredentialRecovery,
	credentialFailureStatus,
	type ForwardedConnectionCredential,
} from "./credential-errors";
import {
	getClientCredentialsCacheKey,
	resolveClientCredentialsToken,
} from "./credential-cache";
import { selectedConnectionInstanceId } from "./credential-identity";
import type { fetchOrgConnectionToken } from "./credential-token-lookup";
import type { fetchConnectionToken } from "./handler-connection-credentials";
import type { ToolExecutionContext, RpcToolResult } from "./handler-types";

export interface ExternalTransportCredentials {
	fetchConnectionToken: typeof fetchConnectionToken;
	fetchOrgConnectionToken: typeof fetchOrgConnectionToken;
}

export interface ExternalTransportTarget {
	endpoint: string;
	params: Record<string, unknown>;
	headers: Record<string, string>;
	delegation: Awaited<ReturnType<typeof resolveEmbeddedHostDelegation>>;
	delegatedTransportToken: string | undefined;
	forwardedCredential: ForwardedConnectionCredential | undefined;
	selectedCredential: Awaited<
		ReturnType<typeof fetchConnectionToken>
	>["selectedCredential"];
}

export async function resolveExternalTransportTarget(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	credentials: ExternalTransportCredentials,
	isDev: boolean,
): Promise<ExternalTransportTarget | RpcToolResult> {
	const address = resolveToolAddress({ ...config, endpoint }, input, { isDev });
	if ("error" in address)
		return { data: { error: address.error }, status: 400 };
	const { endpoint: resolvedEndpoint, params } = address;

	let delegation: Awaited<ReturnType<typeof resolveEmbeddedHostDelegation>>;
	try {
		delegation = await resolveEmbeddedHostDelegation(ctx, config);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		if (error instanceof EmbeddedHostDelegationUnavailableError) {
			return { data: { error: UNAVAILABLE_MESSAGE }, status: 503 };
		}
		return {
			data: { error: "Embedded host delegation denied" },
			status: 403,
		};
	}

	// NOTE: Do not call enforceContextParams() here. External transport sends
	// params directly to third-party REST APIs (Neo4j, accounting APIs, etc.) which
	// may reject or misroute on unknown fields like appId/tediId.
	// Cross-scope security is handled by the auth layer (connection tokens are
	// org-scoped via callerIdentity) — same rationale as MCP transport.

	// Build headers, then let the request body encoder set Content-Type.
	const headers: Record<string, string> = {};
	let delegatedTransportToken: string | undefined;
	let forwardedCredential: ForwardedConnectionCredential | undefined;

	if (
		!delegation &&
		toolRequiresEmbeddedSession({
			config,
			appMetadata: ctx.appMetadata,
			appOrganizationId: ctx.app?.organizationId,
			callerOrganizationId: ctx.callerIdentity?.organizationId,
		})
	)
		return { data: { error: EMBEDDED_SESSION_REQUIRED_MESSAGE }, status: 403 };

	let selectedCredential: Awaited<
		ReturnType<typeof fetchConnectionToken>
	>["selectedCredential"];
	if (delegation) {
		const credentialResult = await credentials.fetchOrgConnectionToken(
			{
				...ctx,
				// The API has verified this exact source/installation/callable.
				// Carry only its bounded credential-read capability and worker
				// provenance, never the caller's broader scopes or human identity.
				callerIdentity: {
					...ctx.callerIdentity!,
					authType: "service",
					scopes: ["connections.execute"],
					userId: undefined,
					kernel: false,
				},
			},
			delegation.connectionProviderId,
			delegation.providerOrganizationId,
			"tenant",
			delegation.connectionScopes,
		);
		if (!credentialResult.token)
			return {
				data: buildCredentialErrorData(credentialResult, {
					providerId: delegation.connectionProviderId,
					scope: "tenant",
					scopes: delegation.connectionScopes,
				}),
				status: credentialFailureStatus(credentialResult),
				...(credentialResult.status === 404
					? { credentialMissing: true as const }
					: {}),
				connectionRecovery: buildCredentialRecovery(credentialResult, {
					providerId: delegation.connectionProviderId,
					scope: "tenant",
					scopes: delegation.connectionScopes,
				}),
			};
		delegatedTransportToken = credentialResult.token;
		forwardedCredential = {
			selectedCredential: credentialResult.selectedCredential,
			headerName: delegation.authHeader,
			headerValue: delegation.authTemplate.replace(
				"{token}",
				credentialResult.token,
			),
		};
	} else if (config.auth) {
		if (config.auth.type === "connection" && config.auth.connectionId) {
			// _aggregateConnectionLabel is a legacy routing hint for stored
			// aggregator metadata. New apps should use project-specific outbound
			// app IDs in auth.connectionId.
			const effectiveLabel =
				(readToolConfigExtension(config, "_aggregateConnectionLabel") as
					| string
					| undefined) ?? ctx.connectionLabel;
			const credentialResult = await credentials.fetchConnectionToken(
				ctx,
				config.auth.connectionId,
				config.auth.credentialScope ?? config.auth.scope,
				config.auth.scopes,
				effectiveLabel,
				config.auth.credentialPreference,
				params,
			);
			if (!credentialResult.token) {
				return {
					data: buildCredentialErrorData(credentialResult, {
						preference: config.auth.credentialPreference,
						providerId: config.auth.connectionId,
						connectionInstanceId: selectedConnectionInstanceId(ctx),
						scope: config.auth.credentialScope ?? config.auth.scope,
						scopes: config.auth.scopes,
					}),
					status: credentialFailureStatus(credentialResult),
					...(credentialResult.status === 404
						? { credentialMissing: true as const }
						: {}),
					connectionRecovery: buildCredentialRecovery(credentialResult, {
						providerId: config.auth.connectionId,
						connectionInstanceId: selectedConnectionInstanceId(ctx),
						scope: config.auth.credentialScope ?? config.auth.scope ?? "tenant",
						scopes: config.auth.scopes,
					}),
				};
			}

			selectedCredential = credentialResult.selectedCredential;
			let token = credentialResult.token;

			// OAuth2 client credentials exchange: stored credential is base64(client_id:client_secret),
			// exchange it for a bearer token via the provider's token endpoint.
			if (config.auth.clientCredentials?.tokenUrl) {
				const ccCacheKey = getClientCredentialsCacheKey(
					ctx.callerIdentity?.tediId ??
						ctx.callerIdentity?.organizationId ??
						"",
					config.auth.connectionId,
					config.auth.clientCredentials.tokenUrl,
					effectiveLabel,
				);
				const result = await resolveClientCredentialsToken(
					credentialResult.token,
					config.auth.clientCredentials.tokenUrl,
					config.auth.clientCredentials.grantType ?? "client_credentials",
					ccCacheKey,
					isDev,
				);
				if (!result.token) {
					return {
						data: {
							error: result.error ?? "Client credentials exchange failed",
						},
						status: 401,
					};
				}
				token = result.token;
			}

			const headerName = config.auth.header ?? "Authorization";
			const template = config.auth.template ?? "Bearer {token}";
			const finalToken =
				config.auth.encoding === "base64" ? btoa(token) : token;
			headers[headerName] = template.replace("{token}", finalToken);
			forwardedCredential = {
				selectedCredential: credentialResult.selectedCredential,
				headerName,
				headerValue: headers[headerName]!,
			};
		} else if (config.auth.type === "header" && config.auth.value) {
			const headerName = config.auth.header ?? "Authorization";
			headers[headerName] = config.auth.value;
		}
	}

	return {
		endpoint: resolvedEndpoint,
		params,
		headers,
		delegation,
		delegatedTransportToken,
		forwardedCredential,
		selectedCredential,
	};
}

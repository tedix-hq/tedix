import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	DOCS_TOOL_SCOPES,
	type DocsToolName,
} from "@tedix/api-contract/contracts/docs-tool-scopes";
import { McpTaskError } from "@tedix/mcp-shared/tasks";
import { cmsSiteHeaders } from "@tedix/worker-kit/request-auth";
import {
	CALLER_TRUST_HEADER,
	resolveCallerTrustTier,
} from "@tedix/mcp-shared/auth/caller-trust";
import { requiredTediMcpToolScope } from "@tedix/mcp-shared/auth/scopes";
import {
	actingMemberSubject,
	normalizeCallerIdentity,
} from "./caller-identity-resolution";
import {
	getClientCredentialsCacheKey,
	resolveClientCredentialsToken,
} from "./credential-cache";
import { fetchConnectionToken } from "./handler-connection-credentials";
import {
	getTedixManagedTediHost,
	resolveManagedMcpAuthHeaders,
} from "./managed-mcp-auth";
import { resolveServiceBinding } from "./service-binding";
import {
	readToolConfigExtension,
	readToolConfigString,
	readToolSite,
} from "./tool-config-extensions";
import { resolveOrgToolGateway } from "./tool-gateway";
import {
	taskPollContext,
	type UpstreamTaskHandlerInput,
	type UpstreamTaskRoute,
} from "./upstream-task-links";

/**
 * Rebuild the outbound headers for one upstream tasks/* call, re-resolving
 * the credential leg exactly as a fresh `tools/call` would. Throws
 * `McpTaskError` when access can no longer be proven.
 */
export async function upstreamTaskCallTarget(
	input: UpstreamTaskHandlerInput,
	route: UpstreamTaskRoute,
	config: ToolConfig,
	taskId: string,
): Promise<{
	url: string;
	headers: Record<string, string>;
	fetcher: typeof globalThis.fetch;
	modernOnly: boolean;
}> {
	const env = input.env;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	const connectionLabel = route.connectionLabel ?? input.connectionLabel;
	let url = route.url;
	let fetcher: typeof globalThis.fetch = globalThis.fetch.bind(globalThis);
	let modernOnly = false;
	const ctx = taskPollContext(input, config, route.toolId, connectionLabel);
	const isDev = env.ENVIRONMENT === "development";

	switch (route.authKind) {
		case "connection": {
			if (config.auth?.type !== "connection" || !config.auth.connectionId) {
				throw McpTaskError.notFound(taskId);
			}
			const credentialResult = await fetchConnectionToken(
				ctx,
				config.auth.connectionId,
				config.auth.credentialScope ?? config.auth.scope,
				config.auth.scopes,
				connectionLabel,
				config.auth.credentialPreference,
				{},
			);
			if (!credentialResult.token) {
				throw new McpTaskError(
					-32_603,
					"Connection credential is no longer available for this task",
					{ taskId, status: credentialResult.status },
				);
			}
			const owner = route.credentialOwner;
			if (owner) {
				const selected = credentialResult.selectedCredential;
				if (
					!selected ||
					selected.providerId !== owner.providerId ||
					selected.scope !== owner.scope ||
					(selected.organizationId ?? undefined) !== owner.organizationId ||
					("userId" in selected ? selected.userId : undefined) !==
						owner.userId ||
					(selected.connectionInstanceId ?? undefined) !==
						owner.connectionInstanceId
				) {
					throw new McpTaskError(
						-32_603,
						"The credential the upstream task was created under changed; refusing to poll it",
						{ taskId },
					);
				}
			}
			let token = credentialResult.token;
			if (config.auth.clientCredentials?.tokenUrl) {
				const result = await resolveClientCredentialsToken(
					token,
					config.auth.clientCredentials.tokenUrl,
					config.auth.clientCredentials.grantType ?? "client_credentials",
					getClientCredentialsCacheKey(
						input.callerIdentity?.tediId ??
							input.callerIdentity?.organizationId ??
							"",
						config.auth.connectionId,
						config.auth.clientCredentials.tokenUrl,
						connectionLabel,
					),
					isDev,
				);
				if (!result.token) {
					throw new McpTaskError(
						-32_603,
						result.error ?? "Client credentials exchange failed",
						{ taskId },
					);
				}
				token = result.token;
			}
			const headerName = config.auth.header ?? "Authorization";
			const template = config.auth.template ?? "Bearer {token}";
			const finalToken =
				config.auth.encoding === "base64" ? btoa(token) : token;
			headers[headerName] = template.replace("{token}", finalToken);
			break;
		}
		case "static": {
			if (config.auth?.type !== "header" || !config.auth.value) {
				throw McpTaskError.notFound(taskId);
			}
			headers[config.auth.header ?? "Authorization"] = config.auth.value;
			break;
		}
		case "service": {
			const binding = resolveServiceBinding(route.url, env);
			if (!binding) throw McpTaskError.notFound(taskId);
			fetcher = binding.fetch.bind(binding);
			if (!env.PLATFORM_SERVICE_TOKEN) {
				throw new McpTaskError(
					-32_603,
					"Platform service token is not configured",
					{ taskId },
				);
			}
			headers.Authorization = `Bearer ${env.PLATFORM_SERVICE_TOKEN}`;
			headers["X-Service-Binding"] = "true";
			if (binding === env.CMS || binding === env.DOCS) {
				const site = readToolSite(config, connectionLabel);
				if (site) Object.assign(headers, cmsSiteHeaders(site));
			}
			const managedTediHost = getTedixManagedTediHost(route.url);
			if (managedTediHost) {
				modernOnly = true;
				headers["X-Tedix-Host"] = managedTediHost;
				const targetTediOrgId = readToolConfigString(
					config,
					"_aggregateTediOrgId",
				);
				headers[CALLER_TRUST_HEADER] = resolveCallerTrustTier(
					input.callerIdentity,
					targetTediOrgId,
				);
				const aggregateRemoteName = readToolConfigExtension(
					config,
					"_aggregateTediRemoteName",
				);
				const namespacedRemoteName = route.toolId.includes("__")
					? route.toolId.slice(route.toolId.indexOf("__") + 2)
					: route.toolId.includes(":")
						? route.toolId.slice(route.toolId.lastIndexOf(":") + 1)
						: route.toolId.includes(".")
							? route.toolId.slice(route.toolId.lastIndexOf(".") + 1)
							: null;
				const delegatedToolName =
					typeof aggregateRemoteName === "string"
						? aggregateRemoteName
						: (namespacedRemoteName ?? config.mcpToolName ?? route.toolId);
				headers["X-Tedix-Tedi-Scopes"] =
					requiredTediMcpToolScope(delegatedToolName);
				headers["X-Tedix-Mcp-Delegated-Tool"] = delegatedToolName;
				const aggregateTediOrgId = readToolConfigExtension(
					config,
					"_aggregateTediOrgId",
				);
				headers["X-Tedix-Org-Id"] =
					typeof aggregateTediOrgId === "string"
						? aggregateTediOrgId
						: input.organizationId;
				const actingMember = actingMemberSubject(input.callerIdentity);
				if (actingMember) headers["X-Tedix-Acting-User"] = actingMember;
			} else if (binding === env.DOCS) {
				modernOnly = true;
				const delegatedScope =
					DOCS_TOOL_SCOPES[(config.mcpToolName ?? "") as DocsToolName];
				if (delegatedScope) {
					headers["X-Tedix-Delegated-Scope"] = delegatedScope;
				}
			}
			if (
				input.bearerToken &&
				(input.callerIdentity?.authType === "oauth" ||
					input.callerIdentity?.authType === "user" ||
					(input.callerIdentity?.authType === "external_agent" &&
						binding !== env.DOCS))
			) {
				headers["X-Forwarded-Authorization"] = `Bearer ${input.bearerToken}`;
			}
			if (input.callerIdentity) {
				const actor = normalizeCallerIdentity(input.callerIdentity);
				headers["X-Tedix-Actor-Type"] = actor.actorType;
				headers["X-Tedix-Actor-Id"] = actor.actorId;
				if (actor.externalAgentSessionId) {
					headers["X-Tedix-Agent-Session-Id"] = actor.externalAgentSessionId;
				}
			}
			// Docs may also carry the caller's governed provider credential on a
			// dedicated internal header (private checkouts); the same re-check
			// applies as the standalone connection leg below.
			if (
				binding === env.DOCS &&
				config.auth?.type === "connection" &&
				config.auth.connectionId
			) {
				const providerResult = await fetchConnectionToken(
					ctx,
					config.auth.connectionId,
					config.auth.credentialScope ?? config.auth.scope,
					config.auth.scopes,
					connectionLabel,
					config.auth.credentialPreference,
					{},
				);
				if (!providerResult.token) {
					throw new McpTaskError(
						-32_603,
						"Connection credential is no longer available for this task",
						{ taskId, status: providerResult.status },
					);
				}
				const owner = route.credentialOwner;
				if (owner) {
					const selected = providerResult.selectedCredential;
					if (
						!selected ||
						selected.providerId !== owner.providerId ||
						selected.scope !== owner.scope ||
						(selected.organizationId ?? undefined) !== owner.organizationId ||
						("userId" in selected ? selected.userId : undefined) !==
							owner.userId ||
						(selected.connectionInstanceId ?? undefined) !==
							owner.connectionInstanceId
					) {
						throw new McpTaskError(
							-32_603,
							"The credential the upstream task was created under changed; refusing to poll it",
							{ taskId },
						);
					}
				}
				const finalToken =
					config.auth.encoding === "base64"
						? btoa(providerResult.token)
						: providerResult.token;
				const template = config.auth.template ?? "Bearer {token}";
				headers["X-Tedix-Provider-Authorization"] = template.replace(
					"{token}",
					finalToken,
				);
			}
			break;
		}
		case "managed": {
			const aggregateTediId = readToolConfigExtension(
				config,
				"_aggregateTediId",
			);
			const aggregateTediOrgId = readToolConfigExtension(
				config,
				"_aggregateTediOrgId",
			);
			Object.assign(
				headers,
				await resolveManagedMcpAuthHeaders({
					serverUrl: route.url,
					env,
					tediId:
						typeof aggregateTediId === "string"
							? aggregateTediId
							: (input.callerIdentity?.tediId ?? null),
					orgId:
						typeof aggregateTediOrgId === "string"
							? aggregateTediOrgId
							: input.organizationId,
				}),
			);
			break;
		}
		case "gateway": {
			const resolution = await resolveOrgToolGateway(ctx);
			if (resolution.kind !== "ready") {
				throw new McpTaskError(
					-32_603,
					`Organization tool gateway is not usable: ${
						resolution.kind === "none"
							? "no gateway is configured anymore"
							: resolution.reason
					}`,
					{ taskId },
				);
			}
			const gateway = resolution.gateway;
			// Policy may have moved the endpoint since create; poll the
			// re-resolved one, with the same redirect veto as tools/call.
			url = gateway.endpoint;
			fetcher = async (fetchInput, init) => {
				const response = await globalThis.fetch(fetchInput, {
					...init,
					redirect: "manual",
				});
				if (response.status >= 300 && response.status < 400)
					throw new Error(
						`organization tool gateway attempted a redirect (status ${response.status})`,
					);
				return response;
			};
			headers[gateway.authHeader] =
				gateway.authHeader === "authorization"
					? `Bearer ${gateway.credential}`
					: gateway.credential;
			break;
		}
		case "none":
			break;
	}
	return { url, headers, fetcher, modernOnly };
}

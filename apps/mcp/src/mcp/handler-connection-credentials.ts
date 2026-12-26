import { SelectedConnectionCredentialSchema } from "@tedix/api-contract/schemas/connection-credentials";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getApiClient } from "../lib/api-client";
import { callApiRpc } from "../lib/rpc";
import { contentFreeMcpException, createMcpLogger } from "../log";
import {
	credentialLookup,
	credentialLookupTimeout,
	type CredentialFetchResult,
} from "./credential-errors";
import {
	credentialActingUserId,
	connectionToolIdentity,
	selectedConnectionInstanceId,
} from "./credential-identity";
import {
	type CredentialPreference,
	type CredentialResolutionScope,
	fetchOrgConnectionToken,
	fetchTediConnectionToken,
} from "./credential-token-lookup";
import type { ToolExecutionContext } from "./handler-types";
import { homeConnectionBinding } from "./home-connection-binding";
import { summarizeRpcErrorResponse } from "./handler-log-redaction";
import { readToolConfigExtension } from "./tool-config-extensions";

/**
 * Connection credential resolution for tool execution: picks the Poppy, tedi
 * or organization lookup for a call. Error shapes live in credential-errors.ts,
 * caller identity in credential-identity.ts, the client-credentials cache in
 * credential-cache.ts and the tedi/organization lookups in
 * credential-token-lookup.ts.
 */

const log = createMcpLogger("mcp.tool_handler");

export function isOperationalTediRecord(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (
		record.runtimeState === "archived" ||
		record.runtime_state === "archived"
	) {
		return false;
	}
	const status = record.status;
	return !["error", "paused", "provisioning"].includes(
		typeof status === "string" ? status : "",
	);
}

async function resolveFallbackTediIdForOrg(
	ctx: ToolExecutionContext<ToolConfig>,
	organizationId: string,
): Promise<string | null> {
	try {
		const client = getApiClient({
			serviceFetch: ctx.env.API_SERVICE,
			orgId: organizationId,
		});
		const result = await client.tedis.list({});
		const operational = result.data?.find(isOperationalTediRecord);
		return (operational as { id?: string } | undefined)?.id ?? null;
	} catch (err) {
		log.warn("Fallback tedi lookup failed", {
			event: "handler.fallback_tedi_lookup_failed",
			organizationId,
			appId: ctx.appId,
			toolName: ctx.toolId,
			outcome: "unavailable",
			error: contentFreeMcpException(err),
		});
		return null;
	}
}

// =========================================================================
// Credential Resolution — fetch token from Descope Token Vault
// =========================================================================

/**
 * Fetch a connection token from Descope Token Vault via the connections API.
 * Uses service binding to call connections.fetchTediToken internally.
 */
export async function fetchConnectionToken(
	ctx: ToolExecutionContext<ToolConfig>,
	connectionId: string,
	scope?: CredentialResolutionScope,
	authScopes?: string[],
	label?: string,
	preference?: CredentialPreference,
	providerArguments?: Record<string, unknown>,
): Promise<CredentialFetchResult> {
	const tediId = ctx.callerIdentity?.tediId;
	const organizationId =
		ctx.callerIdentity?.organizationId ?? ctx.app?.organizationId;
	const tenantOrganizationId = ctx.app?.organizationId ?? organizationId;
	const resolvedScope = scope ?? "tenant";

	const approved = ctx.callerIdentity?.verifiedHomeConnection;
	if (approved) {
		const auth = ctx.config.auth;
		const configuredLabel =
			readToolConfigExtension(ctx.config, "_aggregateConnectionLabel") ??
			undefined;
		if (
			approved.organizationId !== organizationId ||
			approved.organizationId !== tenantOrganizationId ||
			approved.binding !== homeConnectionBinding(ctx.config) ||
			connectionId !== auth?.connectionId ||
			resolvedScope !== (auth.credentialScope ?? auth.scope ?? "tenant") ||
			preference !== auth.credentialPreference ||
			label !== configuredLabel ||
			JSON.stringify(authScopes ?? []) !== JSON.stringify(auth.scopes ?? []) ||
			ctx.requestedConnectionInstanceId
		) {
			return {
				token: null,
				status: 403,
				detail:
					"The app's approved connection has changed. Request a new approval.",
			};
		}
		// Resolve the approved hybrid choice inside this call, before dispatch.
		// The org lookup never substitutes a tedi owner's personal credential.
		return fetchOrgConnectionToken(
			ctx,
			connectionId,
			approved.organizationId,
			resolvedScope,
			authScopes,
			label,
			preference,
			providerArguments,
			true,
		);
	}

	if (ctx.verifiedPoppyAppId) {
		if (
			ctx.callerIdentity ||
			ctx.verifiedPoppyAppId !== ctx.appId ||
			connectionToolIdentity(ctx).appId !== ctx.appId ||
			resolvedScope !== "tenant" ||
			ctx.config.transport !== "mcp" ||
			ctx.config.auth?.clientCredentials ||
			!ctx.app.organizationId
		) {
			return {
				token: null,
				status: 403,
				detail:
					"Poppy connection access is restricted to this app's organization tools",
			};
		}
		let response: Awaited<ReturnType<typeof callApiRpc>>;
		try {
			response = await credentialLookup(
				ctx,
				"connections/fetchPoppyToken",
				{
					organizationId: ctx.app.organizationId,
					appId: ctx.appId,
					toolId: ctx.toolId,
					mcpServerUrl: ctx.config.mcpServerUrl,
					mcpToolName: ctx.config.mcpToolName,
					providerId: connectionId,
					connectionInstanceId: selectedConnectionInstanceId(ctx),
					arguments: providerArguments ?? {},
				},
				{
					"X-Tedix-Auth-Poppy-App-Id": ctx.appId,
					"X-Tedix-Org-Id": ctx.app.organizationId,
					"X-Tedix-Mcp-Tool-Id": ctx.toolId,
				},
			);
		} catch (error) {
			const timedOut = credentialLookupTimeout(ctx, error);
			if (timedOut) return timedOut;
			throw error;
		}
		const { data, status } = response;
		if (status >= 400)
			return {
				token: null,
				status,
				detail: summarizeRpcErrorResponse(data).summary,
			};
		const token =
			isRecord(data) && typeof data.accessToken === "string"
				? data.accessToken
				: null;
		const selected = SelectedConnectionCredentialSchema.safeParse(
			isRecord(data) ? data.selectedCredential : undefined,
		);
		return {
			token,
			...(token && selected.success
				? { selectedCredential: selected.data }
				: {}),
		};
	}

	if (!tediId && !organizationId) {
		log.error("Connection token lookup lacks caller identity", {
			event: "handler.credential_identity_missing",
			appId: ctx.appId,
			toolName: ctx.toolId,
			connectionId,
			outcome: "invalid",
		});
		return {
			token: null,
			detail: "no tediId or organizationId in caller identity",
		};
	}

	if (!tediId) {
		if (
			resolvedScope === "user" &&
			ctx.requestedConnectionInstanceId &&
			!credentialActingUserId(ctx)
		)
			return {
				token: null,
				status: 403,
				detail: "Selecting a personal account requires its signed-in owner",
			};
		if (resolvedScope === "user" && !ctx.callerIdentity?.userId) {
			const fallbackTediId = await resolveFallbackTediIdForOrg(
				ctx,
				organizationId!,
			);
			if (fallbackTediId) {
				return fetchTediConnectionToken(
					ctx,
					fallbackTediId,
					connectionId,
					resolvedScope,
					authScopes,
					label,
					preference,
					providerArguments,
				);
			}
		}
		return fetchOrgConnectionToken(
			ctx,
			connectionId,
			organizationId!,
			resolvedScope,
			authScopes,
			label,
			preference,
			providerArguments,
		);
	}

	if (resolvedScope === "tenant" && tenantOrganizationId) {
		return fetchOrgConnectionToken(
			ctx,
			connectionId,
			tenantOrganizationId,
			resolvedScope,
			authScopes,
			label,
			preference,
			providerArguments,
		);
	}

	return fetchTediConnectionToken(
		ctx,
		tediId,
		connectionId,
		resolvedScope,
		authScopes,
		label,
		preference,
		providerArguments,
	);
}

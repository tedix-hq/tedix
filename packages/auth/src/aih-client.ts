import { descopeAihUrl, type AihEnv } from "./aih-config.ts";
import { descopeManagementFetch } from "./descope-fetch.ts";

export interface McpServerClientRecord {
	id: string;
	name?: string | null;
	clientId?: string | null;
	client_id?: string | null;
	mcpServerId?: string | null;
	scopes?: string[] | null;
	tags?: string[] | null;
	status?: string | null;
	[key: string]: unknown;
}

export interface McpServerClientCreateParams {
	name: string;
	mcpServerId: string;
	scopes?: string[];
	tags?: string[];
	approvedCallbackUrls?: string[];
	logo?: string;
	forceAddAllAuthorizationInfo?: boolean;
}

export interface McpServerClientUpdateParams extends McpServerClientCreateParams {
	id: string;
}

export interface McpServerClientCredentials {
	id: string;
	clientId: string;
	clientSecret: string;
}

function postDescopeManagementJson(
	env: AihEnv,
	path: string,
	body: unknown,
	options: {
		idempotent: boolean;
		errorPrefix: string;
		deadline?: number;
		timeoutMs?: number;
		minAttemptMs?: number;
	},
): Promise<Response> {
	return descopeManagementFetch(env, {
		url: descopeAihUrl(env, path),
		method: "POST",
		body,
		idempotent: options.idempotent,
		errorPrefix: options.errorPrefix,
		deadline: options.deadline,
		timeoutMs: options.timeoutMs,
		minAttemptMs: options.minAttemptMs,
	});
}

function getClientIdFromRecord(client: McpServerClientRecord): string | null {
	return client.clientId ?? client.client_id ?? null;
}

function normalizeClientList(data: unknown): McpServerClientRecord[] {
	const body = data as {
		clients?: McpServerClientRecord[];
		data?: McpServerClientRecord[];
		client?: McpServerClientRecord;
	};
	if (Array.isArray(body.clients)) return body.clients;
	if (Array.isArray(body.data)) return body.data;
	if (body.client) return [body.client];
	return [];
}

function normalizeClientRecord(data: unknown): McpServerClientRecord | null {
	const body = data as {
		client?: McpServerClientRecord;
		data?: McpServerClientRecord;
	};
	return body.client ?? body.data ?? null;
}

/**
 * Create a pre-registered client on an AIH MCP server.
 *
 * This is the management-plane equivalent of setting up an M2M client for a
 * tedi. Descope policies only filter human authorization-code tokens; for
 * client_credentials tedis, the MCP server client scopes are the source of truth.
 */
export async function createDescopeMcpServerClient(
	env: AihEnv,
	params: McpServerClientCreateParams,
): Promise<McpServerClientCredentials> {
	const response = await postDescopeManagementJson(
		env,
		"/v1/mgmt/mcp/server/client/create",
		params,
		{
			idempotent: false,
			errorPrefix: "AIH MCP server client create failed",
		},
	);
	const data = (await response.json()) as {
		id?: string;
		clientId?: string;
		client_id?: string;
		cleartext?: string;
		client?: McpServerClientRecord & {
			cleartext?: string;
			clientSecret?: string;
			client_secret?: string;
		};
	};
	const client = data.client;
	const id = data.id ?? client?.id;
	const clientId =
		data.clientId ??
		data.client_id ??
		(client ? getClientIdFromRecord(client) : null);
	const clientSecret =
		data.cleartext ??
		client?.cleartext ??
		client?.clientSecret ??
		client?.client_secret;

	if (!id || !clientId || !clientSecret) {
		throw new Error(
			"AIH MCP server client create response missing id, clientId, or cleartext secret",
		);
	}

	return { id, clientId, clientSecret };
}

/**
 * Update a pre-registered AIH MCP server client. Descope's endpoint expects the
 * full mutable client payload, so callers pass the current id plus target fields.
 *
 * Known flakiness: `/v1/mgmt/mcp/server/client/update` has returned intermittent
 * 500s on scope changes. For a SCOPE change, prefer delete + recreate (as
 * `tedi-aih-client-sync.ts` does) — but note that path ROTATES the client secret,
 * so it is only safe when the caller re-persists the new credentials. For
 * metadata-only edits (tags, name) that must keep the existing secret, use this
 * update in place and let the caller handle a transient 500 via retry.
 */
export async function updateDescopeMcpServerClient(
	env: AihEnv,
	params: McpServerClientUpdateParams,
): Promise<McpServerClientRecord> {
	const response = await postDescopeManagementJson(
		env,
		"/v1/mgmt/mcp/server/client/update",
		params,
		{
			idempotent: false,
			errorPrefix: "AIH MCP server client update failed",
		},
	);
	const client = normalizeClientRecord(await response.json());
	if (!client?.id) {
		throw new Error("AIH MCP server client update response missing client.id");
	}
	return client;
}

/**
 * Search registered clients for an AIH MCP server.
 */
export async function searchDescopeMcpServerClients(
	env: AihEnv,
	params: { mcpServerId: string; name?: string; clientId?: string },
	options?: { deadline?: number; timeoutMs?: number; minAttemptMs?: number },
): Promise<McpServerClientRecord[]> {
	const response = await postDescopeManagementJson(
		env,
		"/v1/mgmt/mcp/server/clients/search",
		params,
		{
			idempotent: true,
			errorPrefix: "AIH MCP server clients search failed",
			deadline: options?.deadline,
			timeoutMs: options?.timeoutMs,
			minAttemptMs: options?.minAttemptMs,
		},
	);
	return normalizeClientList(await response.json());
}

/**
 * Let a person approve fewer scopes than the client requested. Descope stores
 * self-registered (CIMD/DCR) clients with `allowPartialScopes` off, so any
 * narrower consent fails with E108001 even when every scope is optional. The
 * flag is not in the Console or the MCP client update API; patch the client
 * as the third-party application it is.
 */
export async function allowDescopeClientPartialScopes(
	env: AihEnv,
	appId: string,
	options?: { deadline?: number },
): Promise<void> {
	await postDescopeManagementJson(
		env,
		"/v2/mgmt/thirdparty/app/patch",
		{ id: appId, allowPartialScopes: true },
		{
			idempotent: true,
			errorPrefix: "AIH client partial-scope patch failed",
			deadline: options?.deadline,
		},
	);
}

/**
 * Retrieve the current cleartext secret for a pre-registered AIH client.
 */
export async function getDescopeMcpServerClientSecret(
	env: AihEnv,
	params: { id: string; mcpServerId: string },
): Promise<string> {
	const response = await postDescopeManagementJson(
		env,
		"/v1/mgmt/mcp/server/client/secret",
		params,
		{
			idempotent: true,
			errorPrefix: "AIH MCP server client secret load failed",
		},
	);
	const data = (await response.json()) as {
		cleartext?: string;
		clientSecret?: string;
		client_secret?: string;
	};
	const secret = data.cleartext ?? data.clientSecret ?? data.client_secret;
	if (!secret) {
		throw new Error("AIH MCP server client secret response missing cleartext");
	}
	return secret;
}

/**
 * Delete a pre-registered AIH MCP server client.
 */
export async function deleteDescopeMcpServerClient(
	env: AihEnv,
	params: { id: string; mcpServerId: string },
): Promise<void> {
	await postDescopeManagementJson(
		env,
		"/v1/mgmt/mcp/server/client/delete",
		params,
		{
			idempotent: false,
			errorPrefix: "AIH MCP server client delete failed",
		},
	);
}

/**
 * Delete many pre-registered clients on one AIH MCP server in a single call.
 *
 * The reaper drains hundreds of expired external-agent clients per run, and one
 * request per client is both slow and rate-limit-prone. Descope's plural
 * endpoint deletes an id list against a single `mcpServerId`; callers group ids
 * by server and chunk each group (Descope accepts large lists, but a bounded
 * chunk keeps a failed request's blast radius small and the retry cheap).
 * Idempotent by nature — deleting an already-absent id is not an error.
 */
export async function deleteDescopeMcpServerClients(
	env: AihEnv,
	params: { ids: string[]; mcpServerId: string },
): Promise<void> {
	if (params.ids.length === 0) return;
	await postDescopeManagementJson(
		env,
		"/v1/mgmt/mcp/server/clients/delete",
		params,
		{
			idempotent: true,
			errorPrefix: "AIH MCP server clients batch delete failed",
		},
	);
}

// Inbound-application (thirdparty) consent search and deletion use the SDK
// (`management.inboundApplication.searchConsents` / `deleteConsents`), not a
// raw-fetch mirror. `releaseUnusedProviderConsent` in apps/api deletes a
// person's consent once no live Tedix sign-in uses it.

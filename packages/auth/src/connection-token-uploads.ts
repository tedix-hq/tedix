import { isRecord } from "@tedix/api-contract/utils/is-record";
import { guardedFetch } from "@tedix/ssrf-guard";
import type { FetchLike } from "./connection-discovery-types.ts";
import {
	isMissingToken,
	isNamedConnectionExternalIdentifier,
} from "./connection-token-errors.ts";
import {
	assertDescopeOk,
	postDescopeManagementJson,
	type DescopeConnectionManagementEnv,
} from "./descope-connection-management.ts";
import type { DescopeClient } from "./descope.ts";

export interface UploadUserApiKeyTokenParams {
	/** Descope outbound app ID. Use project-specific apps instead of labels. */
	appId: string;
	/** Descope user ID that owns the key. */
	userId: string;
	/** Static API key / PAT value to store in Descope's outbound app vault. */
	apiKey: string;
	/** Optional Descope tenant ID for tenant-aware user storage. */
	tenantId?: string;
}

export interface UploadTenantApiKeyTokenParams {
	/** Descope outbound app ID. Use project-specific apps instead of labels. */
	appId: string;
	/** Descope tenant ID that owns the key. */
	tenantId: string;
	/** Static API key / PAT value to store in Descope's outbound app vault. */
	apiKey: string;
}

/** OAuth grant imported into the Descope Token Vault for one owner. */
export type UploadOAuthTokenParams = {
	/** Descope outbound app ID that owns refresh and retrieval policy. */
	appId: string;
	/** Access token returned by the upstream authorization server. */
	accessToken: string;
	/** Refresh token, when the upstream issued one. */
	refreshToken?: string;
	/** Access-token expiry as Unix seconds, when known. */
	accessTokenExpiry?: number;
	/** OAuth token type. MCP authorization uses Bearer unless the AS says otherwise. */
	accessTokenType?: string;
	/** Exact scopes granted by the upstream authorization server. */
	scopes?: string[];
	/** Optional upstream tenant/account identifier. */
	externalIdentifier?: string;
	/** Optional OIDC ID token returned alongside the access token. */
	idToken?: string;
	/** Descope user ID of the person who granted consent. */
	grantedBy: string;
	/** Ask Descope to verify the refresh token while importing it. */
	verifyRefresh?: boolean;
} &
	// The owner: a Descope tenant for an organization-wide grant, or a
	// Descope user for a personal one.
	({ tenantId: string; userId?: never } | { userId: string; tenantId?: never });

export interface ExchangedOAuthToken {
	accessToken: string;
	refreshToken?: string;
	accessTokenExpiry?: number;
	accessTokenType: string;
	scopes?: string[];
	idToken?: string;
}

/**
 * Delete stored connection tokens for a user/app combination.
 * Uses Descope's Outbound Application API for token deletion.
 *
 * At least one of appId or userId must be provided.
 * Token deletion cannot be undone.
 *
 * @param client - Descope management client
 * @param appId - Optional app ID (if omitted, deletes all connections for user)
 * @param userId - Optional user ID (if omitted, deletes all connections for app)
 * @throws Error if neither appId nor userId is provided
 */
export async function deleteConnectionTokens(
	client: DescopeClient,
	appId?: string,
	userId?: string,
): Promise<void> {
	if (!appId && !userId) {
		throw new Error(
			"deleteConnectionTokens requires at least one of appId or userId",
		);
	}

	try {
		assertDescopeOk(
			await client.management.outboundApplication.deleteUserTokens(
				appId,
				userId,
			),
			"outboundApplication.deleteUserTokens",
		);
	} catch (error) {
		console.error("[Auth] deleteConnectionTokens failed:", error);
		throw error;
	}
}

/**
 * Delete the default token for a tenant/app combination.
 *
 * The Descope SDK has no direct tenant token deletion method.
 * Strategy: fetch the tenant token to get its ID, then delete by ID.
 * Returns false if no token is stored or the latest token belongs to a named
 * account. Fails if a default token has no ID.
 *
 * @param client - Descope management client
 * @param appId - The outbound app ID whose tokens should be deleted
 * @param tenantId - Descope tenant ID for the organization
 */
export async function deleteTenantTokens(
	client: DescopeClient,
	appId: string,
	tenantId: string,
): Promise<boolean> {
	try {
		const response =
			await client.management.outboundApplication.fetchTenantToken(
				appId,
				tenantId,
				{ withRefreshToken: false },
			);

		if (isMissingToken(response.code, response.error?.errorCode)) return false;
		assertDescopeOk(response, "outboundApplication.fetchTenantToken");
		const token = response.data;
		if (
			token &&
			"externalIdentifier" in token &&
			isNamedConnectionExternalIdentifier(token.externalIdentifier)
		)
			return false;
		if (!token?.id)
			throw new Error("Tenant token has no ID; deletion cannot be confirmed");
		assertDescopeOk(
			await client.management.outboundApplication.deleteTokenById(token.id),
			"outboundApplication.deleteTokenById",
		);
		return true;
	} catch (error) {
		console.error("[Auth] deleteTenantTokens failed:", error);
		throw error;
	}
}

/**
 * List outbound app IDs for which a user currently has a valid stored token.
 * Returns `null` when Descope cannot answer, so callers can fall back to legacy
 * per-app token probes without hiding connections during a transient API issue.
 *
 * Deliberately does not pass a tenantId to Descope: outbound apps here are
 * project-level (not tenant-scoped), so their stored user tokens aren't
 * tenant-indexed. Filtering by tenantId makes Descope return an empty (but
 * `ok: true`) list for every such app, which would silently hide every real
 * connection instead of surfacing a lookup failure.
 */
export async function listUserConnectedAppIds(
	client: DescopeClient,
	userId: string,
): Promise<Set<string> | null> {
	try {
		const response =
			await client.management.outboundApplication.listAppsWithUserToken(userId);
		if (!response.ok || !response.data) return null;
		return new Set(response.data.filter(Boolean));
	} catch (error) {
		console.warn("[Auth] listUserConnectedAppIds failed:", error);
		return null;
	}
}

// =============================================================================
// API KEY / PAT TOKEN UPLOAD
// =============================================================================

/**
 * Upload a user-scoped API key or Personal Access Token to Descope's outbound app vault.
 *
 * Use a project-specific outbound app ID for distinct credentials
 * (for example one app per PromptWatch project) instead of storing labels.
 */
export async function uploadUserApiKeyToken(
	client: DescopeClient,
	params: UploadUserApiKeyTokenParams,
): Promise<void> {
	try {
		const response =
			await client.management.outboundApplication.uploadUserApiKey(
				params.appId,
				params.userId,
				params.apiKey,
				params.tenantId,
			);
		assertDescopeOk(response, "Descope outbound app user API key upload");
	} catch (error) {
		console.error("[Auth] uploadUserApiKeyToken failed:", error);
		throw error;
	}
}

/**
 * Upload a tenant-scoped API key or Personal Access Token to Descope's outbound app vault.
 *
 * Use a project-specific outbound app ID for distinct credentials
 * (for example one app per PromptWatch project) instead of storing labels.
 */
export async function uploadTenantApiKeyToken(
	client: DescopeClient,
	params: UploadTenantApiKeyTokenParams,
): Promise<void> {
	try {
		const response =
			await client.management.outboundApplication.uploadTenantApiKey(
				params.appId,
				params.tenantId,
				params.apiKey,
			);
		assertDescopeOk(response, "Descope outbound app tenant API key upload");
	} catch (error) {
		console.error("[Auth] uploadTenantApiKeyToken failed:", error);
		throw error;
	}
}

/**
 * Import an OAuth authorization-code result into Descope's tenant Token Vault.
 *
 * This is the settlement boundary for Tedix-owned CIMD callbacks. The caller
 * performs PKCE exchange and issuer validation first; this function moves the
 * resulting secret material directly into Descope and never persists it in D1.
 * Descope then owns refresh rotation and scoped token retrieval.
 */
export async function uploadOAuthToken(
	env: DescopeConnectionManagementEnv,
	params: UploadOAuthTokenParams,
): Promise<void> {
	const kind = params.userId !== undefined ? "user" : "tenant";
	const ownerId = params.userId ?? params.tenantId ?? "";
	if (!params.appId.trim()) throw new Error("OAuth token appId is required");
	if (!ownerId.trim()) throw new Error(`OAuth token ${kind}Id is required`);
	if (!params.accessToken.trim()) {
		throw new Error("OAuth token accessToken is required");
	}
	if (!params.grantedBy.trim()) {
		throw new Error("OAuth token grantedBy is required");
	}
	if (
		params.accessTokenExpiry !== undefined &&
		(!Number.isInteger(params.accessTokenExpiry) ||
			params.accessTokenExpiry <= 0)
	) {
		throw new Error(
			"OAuth token accessTokenExpiry must be positive Unix seconds",
		);
	}

	await postDescopeManagementJson(
		env,
		`/v1/mgmt/outbound/app/${kind}/oauthtoken/upload`,
		{
			appId: params.appId,
			[`${kind}Id`]: ownerId,
			accessToken: params.accessToken,
			...(params.refreshToken ? { refreshToken: params.refreshToken } : {}),
			...(params.accessTokenExpiry !== undefined
				? { accessTokenExpiry: params.accessTokenExpiry }
				: {}),
			accessTokenType: params.accessTokenType || "Bearer",
			...(params.scopes?.length ? { scopes: params.scopes } : {}),
			...(params.externalIdentifier
				? { externalIdentifier: params.externalIdentifier }
				: {}),
			...(params.idToken ? { idToken: params.idToken } : {}),
			grantedBy: params.grantedBy,
			verifyRefresh: params.verifyRefresh ?? false,
		},
		`Descope outbound app ${kind} OAuth token upload`,
	);
}

/** Redeem one CIMD authorization code with PKCE and RFC 8707 binding. */
const CIMD_EXCHANGE_TIMEOUT_MS = 15_000;
const CIMD_TOKEN_RESPONSE_MAX_BYTES = 64 * 1024;

async function readBoundedCimdResponse(
	response: Response,
	signal: AbortSignal,
): Promise<string> {
	const declaredLength = Number(response.headers.get("Content-Length"));
	if (
		Number.isFinite(declaredLength) &&
		declaredLength > CIMD_TOKEN_RESPONSE_MAX_BYTES
	) {
		throw new Error("OAuth token endpoint response is too large");
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const cancelOnAbort = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal.addEventListener("abort", cancelOnAbort, { once: true });
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
	let bytes = 0;
	let text = "";
	try {
		if (signal.aborted) throw new Error("OAuth token exchange timed out");
		for (;;) {
			const { done, value } = await reader.read();
			if (signal.aborted) throw new Error("OAuth token exchange timed out");
			if (done) break;
			bytes += value.byteLength;
			if (bytes > CIMD_TOKEN_RESPONSE_MAX_BYTES) {
				throw new Error("OAuth token endpoint response is too large");
			}
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		signal.removeEventListener("abort", cancelOnAbort);
		void reader.cancel().catch(() => undefined);
	}
}

export async function exchangeCimdAuthorizationCode(
	params: {
		tokenUrl: string;
		code: string;
		codeVerifier: string;
		resource: string;
		redirectUri: string;
		clientId: string;
	},
	fetchFn: FetchLike = fetch,
): Promise<ExchangedOAuthToken> {
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		code: params.code,
		code_verifier: params.codeVerifier,
		redirect_uri: params.redirectUri,
		client_id: params.clientId,
		resource: params.resource,
	});
	const controller = new AbortController();
	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timeoutId = setTimeout(() => {
			controller.abort();
			reject(new Error("OAuth token exchange timed out"));
		}, CIMD_EXCHANGE_TIMEOUT_MS);
	});
	try {
		return await Promise.race([exchange(), timeout]);
	} finally {
		if (timeoutId) clearTimeout(timeoutId);
	}

	async function exchange(): Promise<ExchangedOAuthToken> {
		let response: Response;
		try {
			response = await guardedFetch(
				params.tokenUrl,
				{
					method: "POST",
					headers: {
						Accept: "application/json",
						"Content-Type": "application/x-www-form-urlencoded",
					},
					body,
					signal: controller.signal,
				},
				{ fetchFn, maxRedirects: 0 },
			);
		} catch {
			throw new Error("OAuth token endpoint request failed");
		}
		if (response.status >= 300 && response.status < 400) {
			throw new Error("OAuth token endpoint redirected");
		}
		let text: string;
		try {
			text = await readBoundedCimdResponse(response, controller.signal);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message === "OAuth token endpoint response is too large"
			)
				throw error;
			throw new Error("OAuth token endpoint response could not be read");
		}
		let payload: Record<string, unknown> = {};
		try {
			const parsed: unknown = text ? JSON.parse(text) : {};
			if (!isRecord(parsed)) throw new Error("Invalid token response");
			payload = parsed;
		} catch {
			throw new Error("OAuth token endpoint returned invalid JSON");
		}
		if (!response.ok) {
			throw new Error(`OAuth token exchange failed (HTTP ${response.status})`);
		}
		if (typeof payload.access_token !== "string" || !payload.access_token) {
			throw new Error("OAuth token response missing access_token");
		}
		const expiresIn =
			typeof payload.expires_in === "number" &&
			Number.isFinite(payload.expires_in) &&
			payload.expires_in > 0
				? Math.floor(payload.expires_in)
				: undefined;
		const scope = typeof payload.scope === "string" ? payload.scope.trim() : "";
		return {
			accessToken: payload.access_token,
			...(typeof payload.refresh_token === "string" && payload.refresh_token
				? { refreshToken: payload.refresh_token }
				: {}),
			...(expiresIn
				? { accessTokenExpiry: Math.floor(Date.now() / 1000) + expiresIn }
				: {}),
			accessTokenType:
				typeof payload.token_type === "string" && payload.token_type
					? payload.token_type
					: "Bearer",
			...(scope ? { scopes: scope.split(/\s+/) } : {}),
			...(typeof payload.id_token === "string" && payload.id_token
				? { idToken: payload.id_token }
				: {}),
		};
	}
}

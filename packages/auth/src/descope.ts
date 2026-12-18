/**
 * @tedix/auth - Descope SDK Wrapper
 *
 * Provides Descope management client access and session validation.
 * Works on all Cloudflare Workers with nodejs_compat (wrangler bundles
 * the browser ponyfill from cross-fetch, producing a ~131KB output).
 *
 * Docs: https://docs.descope.com/
 */

import DescopeSdk from "@descope/node-sdk";
import type { DescopeEnv } from "@tedix/auth/types";
import { descopeFetch } from "./descope-fetch.ts";

// =============================================================================
// TYPES
// =============================================================================

/**
 * Descope management client type
 * Re-export so consumers can type-reference without importing the SDK directly
 */
export type DescopeClient = ReturnType<typeof DescopeSdk>;

// =============================================================================
// CLIENT SINGLETON
// =============================================================================

/**
 * FNV-1a 32-bit hash of a string. Used to include the management key in the
 * cache discriminator without storing the raw key in the cache key string.
 */
function simpleHash(s: string): number {
	let h = 2_166_136_261 >>> 0; // FNV-1a offset basis
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16_777_619) >>> 0;
	}
	return h;
}

let cachedClient: DescopeClient | null = null;
let cachedKey: string | null = null;

const DESCOPE_PROVIDER_ERROR_CODE = /^E[0-9]{6}$/;
const DESCOPE_ERROR_BODY_MAX_BYTES = 16 * 1024;

/**
 * Token Vault reads answer 404, or 401 E151103, when no token is stored for
 * that app and tenant or user. The caller decides what the answer means
 * (./connections.ts and the connections inventory treat E151103 as "not
 * connected" for personal lookups), so it is not logged as an SDK error.
 * Every other 401 or 404, such as a rejected management key, still logs.
 */
const TOKEN_VAULT_READ_PATHS = new Set([
	"/v1/mgmt/outbound/app/tenant/token",
	"/v1/mgmt/outbound/app/tenant/token/latest",
	"/v1/mgmt/outbound/app/user/token",
	"/v1/mgmt/outbound/app/user/token/latest",
]);

function isExpectedDescopeMiss(fields: Record<string, unknown>): boolean {
	return (
		typeof fields.path === "string" &&
		TOKEN_VAULT_READ_PATHS.has(fields.path) &&
		(fields.status === 404 ||
			(fields.status === 401 && fields.providerErrorCode === "E151103"))
	);
}

function isDescopeResponseLog(message: unknown): boolean {
	return (
		typeof message === "string" &&
		message.startsWith("Response\n") &&
		message.includes("\nStatus: ")
	);
}

function safeDescopePath(path: unknown): string | undefined {
	if (typeof path !== "string") return undefined;
	const rawPath = path.split(/[?#]/, 1)[0];
	if (!rawPath || rawPath.length > 240) return undefined;
	const pathname = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
	return pathname
		.split("/")
		.map((segment) => {
			if (!segment) return segment;
			return segment.length <= 128 && /^[A-Za-z0-9._~-]+$/.test(segment)
				? segment
				: "<redacted>";
		})
		.join("/");
}

function safeDescopeMethod(method: unknown): string | undefined {
	return typeof method === "string" &&
		["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)
		? method
		: undefined;
}

function descopeStatusClass(status: number): string {
	if (status === 429) return "rate_limited";
	if (status === 401 || status === 403) return "authorization";
	if (status >= 500) return "provider_unavailable";
	if (status >= 400) return "request_rejected";
	return "unexpected_status";
}

// The SDK consumes and caches response.text() before running afterRequest.
async function boundDescopeErrorResponse(
	response: Response,
	oversizedResponses: WeakSet<Response>,
): Promise<Response> {
	if (!response.body) return response;

	const reader = response.body.getReader();
	try {
		const declaredLength = Number(response.headers.get("content-length"));
		if (
			Number.isNaN(declaredLength) ||
			declaredLength <= DESCOPE_ERROR_BODY_MAX_BYTES
		) {
			const buffer = new Uint8Array(DESCOPE_ERROR_BODY_MAX_BYTES);
			let bytes = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return new Response(buffer.subarray(0, bytes), response);
				if (value.byteLength > buffer.length - bytes) break;
				buffer.set(value, bytes);
				bytes += value.byteLength;
			}
		}
		const headers = new Headers(response.headers);
		headers.delete("content-length");
		headers.delete("content-encoding");
		// The SDK parses error responses as JSON even when the body is discarded.
		const oversized = Response.json(
			{},
			{
				status: response.status,
				statusText: response.statusText,
				headers,
			},
		);
		oversizedResponses.add(oversized);
		return oversized;
	} finally {
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

async function readDescopeProviderErrorCode(
	response: Response,
): Promise<string | undefined> {
	try {
		const parsed: unknown = JSON.parse(await response.text());
		const code =
			typeof parsed === "object" && parsed !== null
				? (parsed as { errorCode?: unknown }).errorCode
				: undefined;
		return typeof code === "string" && DESCOPE_PROVIDER_ERROR_CODE.test(code)
			? code
			: undefined;
	} catch {
		return undefined;
	}
}

async function descopeHttpErrorFields(
	request: { path?: unknown; method?: unknown },
	response: Response,
): Promise<Record<string, unknown>> {
	const fields: Record<string, unknown> = { kind: "http_response" };
	const method = safeDescopeMethod(request.method);
	const path = safeDescopePath(request.path);
	if (method) fields.method = method;
	if (path) fields.path = path;
	if (Number.isInteger(response.status)) {
		fields.status = response.status;
		fields.statusClass = descopeStatusClass(response.status);
	}
	const retries = (response as Response & { retries?: unknown }).retries;
	if (
		Number.isInteger(retries) &&
		(retries as number) >= 0 &&
		(retries as number) <= 10
	) {
		fields.retries = retries;
	}
	const providerErrorCode = await readDescopeProviderErrorCode(response);
	if (providerErrorCode) fields.providerErrorCode = providerErrorCode;
	return fields;
}

function descopeDiagnosticFields(
	message: unknown,
	args: readonly unknown[],
): Record<string, unknown> {
	const fields: Record<string, unknown> = { kind: "sdk_diagnostic" };
	if (typeof message === "string") {
		const summary = message.split("\n", 1)[0]?.trim();
		if (summary && summary.length <= 160 && /^[\x20-\x7e]+$/.test(summary)) {
			fields.message = summary;
		}
	}
	const error = [message, ...args].find(
		(arg): arg is Error => arg instanceof Error,
	);
	if (error && /^[A-Za-z0-9_]+$/.test(error.name)) {
		fields.errorName = error.name;
	}
	return fields;
}

/**
 * Get or create singleton Descope management client.
 *
 * The management client requires a management key and is used for
 * user/tenant management operations. For JWT validation, use
 * validateToken from @tedix/auth/jwt (which uses the SDK internally
 * without needing a management key).
 *
 * @param env - Environment variables with Descope credentials
 * @returns Cached or new Descope client instance
 * @throws Error if required environment variables are missing
 */
export function getDescopeClient(env: DescopeEnv): DescopeClient {
	const key = `${env.DESCOPE_BASE_URL || "default"}:${env.DESCOPE_PROJECT_ID}:${simpleHash(env.DESCOPE_MANAGEMENT_KEY ?? "")}`;
	if (cachedClient && cachedKey === key) {
		return cachedClient;
	}

	cachedClient = createDescopeClient(env);
	cachedKey = key;

	return cachedClient;
}

/**
 * Create a new Descope SDK client instance. A `deadline` (epoch ms) bounds
 * every request the client sends; see `DescopeFetchOptions.deadline`.
 */
export function createDescopeClient(
	env: DescopeEnv,
	options?: {
		deadline?: number;
		timeoutMs?: number;
		minAttemptMs?: number;
		/** Every request this client sends is a read that may be sent again. */
		idempotent?: boolean;
	},
): DescopeClient {
	if (!env.DESCOPE_PROJECT_ID) {
		throw new Error("Missing DESCOPE_PROJECT_ID environment variable");
	}

	const oversizedResponses = new WeakSet<Response>();
	return DescopeSdk({
		projectId: env.DESCOPE_PROJECT_ID,
		managementKey: env.DESCOPE_MANAGEMENT_KEY,
		baseUrl: env.DESCOPE_BASE_URL,
		fgaCacheUrl: env.DESCOPE_FGA_CACHE_URL,
		// The SDK otherwise retries 503s, which can repeat an executed mutation.
		hooks: {
			beforeRequest: [(request) => ({ ...request, disableRetry: true })],
			afterRequest: async (request, response) => {
				if (!response || response.ok) return;
				const fields = await descopeHttpErrorFields(request, response);
				if (!oversizedResponses.has(response) && isExpectedDescopeMiss(fields))
					return;
				console.error("[Descope] SDK error", fields);
			},
		},
		fetch: ((input, init) =>
			descopeFetch(String(input), init ?? {}, {
				deadline: options?.deadline,
				timeoutMs: options?.timeoutMs,
				minAttemptMs: options?.minAttemptMs,
				idempotent: options?.idempotent,
				readErrorResponse: (response) =>
					boundDescopeErrorResponse(response, oversizedResponses),
			})) as typeof fetch,
		logger: {
			debug: () => {},
			log: () => {},
			warn: () => console.warn("[Descope] SDK warning"),
			error: (message?: unknown, ...args: unknown[]) => {
				if (isDescopeResponseLog(message)) return;
				console.error(
					"[Descope] SDK error",
					descopeDiagnosticFields(message, args),
				);
			},
		},
	});
}

// =============================================================================
// TENANT MEMBERSHIP
// =============================================================================

/**
 * Check whether a Descope user is a member of a given tenant.
 *
 * Uses the management SDK (`user.loadByUserId`) instead of a hand-rolled
 * `GET /v1/mgmt/user` fetch, which gives descopeFetch-grade resilience
 * (timeout + retry) and removes manual auth-header construction.
 *
 * Tri-state so callers can distinguish a definite answer from an
 * indeterminate one (e.g. for caching decisions):
 * - `true`  — the user is enabled and belongs to the tenant
 * - `false` — the user is not enabled or does not belong to the tenant
 * - `null`  — membership could not be determined (missing management key,
 *   failed API response, or thrown error); callers should fail closed and
 *   must not cache this outcome.
 *
 * @param env - Environment with Descope credentials
 * @param userId - Descope user ID
 * @param tenantId - Descope tenant ID (e.g. `org_<slug>`)
 */
export async function checkUserTenantMembership(
	env: DescopeEnv,
	userId: string,
	tenantId: string,
): Promise<boolean | null> {
	if (!userId || !tenantId) return null;
	if (!env.DESCOPE_MANAGEMENT_KEY) return null;
	try {
		const resp =
			await getDescopeClient(env).management.user.loadByUserId(userId);
		if (!resp.ok || !resp.data) return null;
		if (resp.data.status !== "enabled") return false;
		return (resp.data.userTenants ?? []).some(
			(tenant) => tenant.tenantId === tenantId,
		);
	} catch {
		return null;
	}
}

/** Resolve the current roles of one human user in one exact Descope tenant.
 * A failed management read is indeterminate, so callers must fail closed.
 */
export async function loadUserTenantEditorialIdentity(
	env: DescopeEnv,
	userId: string,
	tenantId: string,
): Promise<{ roles: string[]; email: string; name: string } | null> {
	if (!userId || !tenantId || !env.DESCOPE_MANAGEMENT_KEY) return null;
	try {
		const result =
			await getDescopeClient(env).management.user.loadByUserId(userId);
		if (!result.ok || !result.data) return null;
		if (result.data.status !== "enabled" || result.data.verifiedEmail !== true)
			return null;
		const entityType = result.data.customAttributes?.entityType;
		if (entityType && entityType !== "user") return null;
		if (result.data.loginIds?.some((loginId) => loginId.startsWith("tedi:")))
			return null;
		const matches = (result.data.userTenants ?? []).filter(
			(tenant) => tenant.tenantId === tenantId,
		);
		if (matches.length !== 1) return null;
		const roles = matches[0]?.roleNames;
		if (
			!Array.isArray(roles) ||
			!roles.every((role) => typeof role === "string")
		)
			return null;
		const email = result.data.email?.trim().toLowerCase();
		if (!email) return null;
		return { roles, email, name: result.data.name?.trim() || email };
	} catch {
		return null;
	}
}

/** Reject provider failures without including response data or credentials. */
export function assertDescopeOk(
	response: {
		ok: boolean;
		error?: { errorCode?: string; errorDescription?: string } | null;
	},
	operation: string,
): void {
	if (!response.ok) {
		throw new Error(
			`${operation} failed: ${response.error?.errorCode ?? "unknown"} ${response.error?.errorDescription ?? "Descope request failed"}`,
		);
	}
}

import { isRecord } from "@tedix/api-contract/utils/is-record";

export function extractAccessToken(raw: string): string {
	// Descope Token Vault values are opaque. Provider-specific credential shapes
	// such as `projectId:managementKey` are intentionally composed before upload,
	// so the retrieval path must never split or normalize compound strings.
	return raw;
}

const CONNECTION_LOOKUP_KINDS = [
	"user_latest",
	"user_scoped",
	"tenant_latest",
	"tenant_scoped",
	"named_user_latest",
	"named_user_scoped",
	"named_tenant_latest",
	"named_tenant_scoped",
] as const;
export type ConnectionLookupKind = (typeof CONNECTION_LOOKUP_KINDS)[number];

/** Safe failure classification: never retain provider bodies, tokens, or raw causes. */
export class ConnectionTokenLookupError extends Error {
	readonly status: number | undefined;
	readonly lookupKind: ConnectionLookupKind | undefined;
	readonly upstreamCode: string | undefined;
	constructor(
		status?: number,
		diagnostic?: { lookupKind?: ConnectionLookupKind; upstreamCode?: unknown },
	) {
		const lookupKind =
			diagnostic?.lookupKind &&
			CONNECTION_LOOKUP_KINDS.includes(diagnostic.lookupKind)
				? diagnostic.lookupKind
				: undefined;
		const upstreamCode =
			typeof diagnostic?.upstreamCode === "string" &&
			diagnostic.upstreamCode.length === 7 &&
			/^E[0-9]{6}$/.test(diagnostic.upstreamCode)
				? diagnostic.upstreamCode
				: undefined;
		const safeStatus =
			typeof status === "number" &&
			Number.isInteger(status) &&
			status >= 400 &&
			status <= 599
				? status
				: undefined;
		const details = [
			safeStatus ? `upstream status ${safeStatus}` : null,
			lookupKind,
			upstreamCode,
		].filter(Boolean);
		super(
			`Connection credential lookup unavailable${details.length ? ` (${details.join(", ")})` : ""}`,
		);
		this.name = "ConnectionTokenLookupError";
		this.status = safeStatus;
		this.lookupKind = lookupKind;
		this.upstreamCode = upstreamCode;
	}
}

/** Inspect only a bounded error response; discard every field except its vendor code. */
export async function readLookupErrorCode(
	response: Response,
): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) return undefined;
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 4096) return undefined;
			chunks.push(value);
		}
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
		return isRecord(body) ? body.errorCode : undefined;
	} catch {
		return undefined;
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

/** Descope documents these fields even though the SDK token type omits them.
 * https://docs.descope.com/api/management/outbound-apps/fetch-outbound-app-user-token
 * Keep the provider's raw refresh error out of returned credentials and logs.
 */
export function connectionRefreshState(
	token: {
		accessTokenExpiry?: unknown;
		lastRefreshTime?: unknown;
		lastRefreshError?: unknown;
	},
	now = Math.floor(Date.now() / 1000),
): { reconnectNeeded?: boolean } {
	const expiresAt = Number(token.accessTokenExpiry);
	const lastRefreshTime = Number(token.lastRefreshTime);
	const refreshError =
		typeof token.lastRefreshError === "string"
			? token.lastRefreshError.trim()
			: "";
	// The provider ended the sign-in (OAuth's `invalid_grant`), or renewal failed
	// and the access is used up. Renewal can also fail because the provider was
	// briefly unavailable; the access a person still has then keeps working.
	const refreshFailed =
		refreshError.length > 0 &&
		(/invalid_grant/i.test(refreshError) ||
			!(Number.isSafeInteger(expiresAt) && expiresAt > now));
	// A fetched token still expired after its last refresh has exhausted that
	// refreshed token's lifetime. No provider-specific lifetime is assumed.
	const staleRefresh =
		Number.isSafeInteger(lastRefreshTime) &&
		lastRefreshTime > 0 &&
		Number.isSafeInteger(expiresAt) &&
		expiresAt > lastRefreshTime &&
		expiresAt <= now;
	return refreshFailed || staleRefresh ? { reconnectNeeded: true } : {};
}

/** Tedix-owned selectors are distinct from upstream BYOS metadata. */
export function isNamedConnectionExternalIdentifier(value: unknown): boolean {
	return typeof value === "string" && /^tedix_[0-9a-f-]{36}$/.test(value);
}

/**
 * Descope answers a token lookup for a user or tenant that never connected the
 * app with 401 E151103 rather than 404, while the same management key keeps
 * serving other tokens. That means "not connected", not an outage; every other
 * 401 (such as a rejected management key) stays a lookup failure.
 */
export function isMissingToken(code: number | undefined, errorCode: unknown) {
	return code === 404 || (code === 401 && errorCode === "E151103");
}

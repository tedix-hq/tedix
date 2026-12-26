import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import {
	connectionRefreshState,
	isMissingToken,
	isNamedConnectionExternalIdentifier,
} from "@tedix/auth/connection-token-errors";
import type { ConnectionToken } from "@tedix/auth/connections";

export type CredentialResponse = {
	ok: boolean;
	code?: number;
	error?: { errorCode?: string };
	data?: {
		id?: string;
		tenantId?: string;
		accessToken?: string;
		accessTokenExpiry?: number | string;
		scopes?: string[];
		externalIdentifier?: string;
		lastRefreshTime?: string;
		lastRefreshError?: string;
		reconnectNeeded?: boolean;
	};
};

/** Deliberately return metadata only. Provider outages are never evidence of absence. */
export function summarizeCredential(
	response: CredentialResponse,
	now = Date.now(),
	personal = false,
): {
	reconnectNeeded?: boolean;
	state: ConnectionInventoryRow["accountState"];
	expiresAt: number | null;
	scopes: string[];
} {
	const empty = { expiresAt: null, scopes: [] as string[] };
	if (!response.ok)
		return {
			...empty,
			state:
				response.code === 404 ||
				(personal && isMissingToken(response.code, response.error?.errorCode))
					? "missing"
					: response.code === 401 || response.code === 403
						? "restricted"
						: "unknown",
		};
	if (!response.data) return { ...empty, state: "unknown" };
	if (isNamedConnectionExternalIdentifier(response.data.externalIdentifier))
		return { ...empty, state: "missing" };
	const refresh = response.data.reconnectNeeded
		? { reconnectNeeded: true }
		: connectionRefreshState(response.data, now / 1000);
	if (!response.data.accessToken?.trim() && !refresh.reconnectNeeded)
		return { ...empty, state: "missing" };
	// Descope's wire response encodes int64 timestamps as decimal strings,
	// even though its SDK declares a number. Normalize before projecting metadata.
	const rawExpiry = response.data.accessTokenExpiry;
	const numericExpiry =
		typeof rawExpiry === "number"
			? rawExpiry
			: typeof rawExpiry === "string" && /^\d+$/.test(rawExpiry)
				? Number(rawExpiry)
				: NaN;
	const expiresAt =
		Number.isSafeInteger(numericExpiry) && numericExpiry > 0
			? numericExpiry
			: null;

	return {
		...refresh,
		state:
			refresh.reconnectNeeded || (expiresAt !== null && expiresAt * 1000 <= now)
				? "expired"
				: "present",
		expiresAt,
		scopes: response.data.scopes ?? [],
	};
}

/** The same summary for a token that was already read; null means none is stored. */
export function summarizeToken(
	token: ConnectionToken | null,
): ReturnType<typeof summarizeCredential> {
	return token
		? summarizeCredential({
				ok: true,
				data: {
					accessToken: token.accessToken,
					accessTokenExpiry: token.expiresAt,
					reconnectNeeded: token.reconnectNeeded,
					scopes: token.scopes,
				},
			})
		: { state: "missing", expiresAt: null, scopes: [] };
}

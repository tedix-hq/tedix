import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	ConnectionTokenLookupError,
	connectionRefreshState,
	isMissingToken,
	readLookupErrorCode,
	type ConnectionLookupKind,
} from "./connection-token-errors.ts";
import { tokenCoversScopes } from "./connection-token-scopes.ts";
import type { ConnectionToken } from "./connections.ts";
import { descopeFetch } from "./descope-fetch.ts";
import { DESCOPE_DEFAULT_BASE_URL } from "./types.ts";

export interface PersonalConnectionSelection {
	appId: string;
	userId: string;
	/** Must be derived from an authorized connection instance by the API caller. */
	externalIdentifier: string;
	scopes?: string[];
	/** Sign-ins the person activated for this account; any other is not used. */
	activatedTokenIds?: readonly string[];
}

/**
 * Descope's REST API supports named user grants, but Node SDK 2.17.0 drops
 * externalIdentifier from its fetch payload. Keep that selector on BOTH exact
 * scope and latest-token lookups for both user and tenant grants.
 */
export function fetchPersonalConnectionToken(
	env: {
		DESCOPE_PROJECT_ID: string;
		DESCOPE_MANAGEMENT_KEY: string;
		DESCOPE_BASE_URL?: string;
	},
	selection: PersonalConnectionSelection,
) {
	return fetchNamedConnectionToken(env, selection);
}

export function fetchNamedTenantConnectionToken(
	env: {
		DESCOPE_PROJECT_ID: string;
		DESCOPE_MANAGEMENT_KEY: string;
		DESCOPE_BASE_URL?: string;
	},
	selection: {
		appId: string;
		tenantId: string;
		externalIdentifier: string;
		scopes?: string[];
	},
) {
	return fetchNamedConnectionToken(env, selection);
}

async function fetchNamedConnectionToken(
	env: {
		DESCOPE_PROJECT_ID: string;
		DESCOPE_MANAGEMENT_KEY: string;
		DESCOPE_BASE_URL?: string;
	},
	selection:
		| PersonalConnectionSelection
		| {
				appId: string;
				tenantId: string;
				externalIdentifier: string;
				scopes?: string[];
		  },
): Promise<ConnectionToken | null> {
	let lookupKind: ConnectionLookupKind =
		"userId" in selection
			? selection.scopes?.length
				? "named_user_scoped"
				: "named_user_latest"
			: selection.scopes?.length
				? "named_tenant_scoped"
				: "named_tenant_latest";
	if (
		!selection.appId ||
		!("userId" in selection ? selection.userId : selection.tenantId) ||
		!selection.externalIdentifier.trim() ||
		selection.externalIdentifier.length > 200
	) {
		throw new ConnectionTokenLookupError(undefined, { lookupKind });
	}
	const baseUrl = (env.DESCOPE_BASE_URL || DESCOPE_DEFAULT_BASE_URL).replace(
		/\/$/,
		"",
	);
	const lookup = async (scopes?: string[]): Promise<ConnectionToken | null> => {
		lookupKind =
			"userId" in selection
				? scopes?.length
					? "named_user_scoped"
					: "named_user_latest"
				: scopes?.length
					? "named_tenant_scoped"
					: "named_tenant_latest";
		const response = await descopeFetch(
			`${baseUrl}/v1/mgmt/outbound/app/${"userId" in selection ? "user" : "tenant"}/token${scopes?.length ? "" : "/latest"}`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${env.DESCOPE_PROJECT_ID}:${env.DESCOPE_MANAGEMENT_KEY}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					appId: selection.appId,
					...("userId" in selection
						? { userId: selection.userId }
						: { tenantId: selection.tenantId }),
					externalIdentifier: selection.externalIdentifier,
					...(scopes?.length ? { scopes } : {}),
					options: { withRefreshToken: false, forceRefresh: false },
				}),
			},
			{ idempotent: true },
		);
		if (!response.ok) {
			const upstreamCode = await readLookupErrorCode(response);
			if (isMissingToken(response.status, upstreamCode)) return null;
			throw new ConnectionTokenLookupError(response.status, {
				lookupKind,
				upstreamCode,
			});
		}
		const body: unknown = await response.json();
		const token = isRecord(body) ? body.token : undefined;
		if (
			!isRecord(token) ||
			token.appId !== selection.appId ||
			("userId" in selection
				? token.userId !== selection.userId
				: token.tenantId !== selection.tenantId) ||
			token.externalIdentifier !== selection.externalIdentifier ||
			("userId" in selection &&
				token.tenantId !== undefined &&
				token.tenantId !== "") ||
			typeof token.id !== "string" ||
			!token.id ||
			(token.tokenSub !== undefined && typeof token.tokenSub !== "string")
		) {
			throw new ConnectionTokenLookupError(undefined, { lookupKind });
		}
		if (
			(typeof token.accessToken !== "string" || !token.accessToken) &&
			!connectionRefreshState(token).reconnectNeeded
		)
			return null;
		if (
			token.scopes !== undefined &&
			(!Array.isArray(token.scopes) ||
				!token.scopes.every((scope) => typeof scope === "string"))
		) {
			throw new ConnectionTokenLookupError(undefined, { lookupKind });
		}
		return {
			id: token.id,
			accessToken:
				typeof token.accessToken === "string" ? token.accessToken : "",
			...connectionRefreshState(token),
			externalIdentifier: selection.externalIdentifier,
			...(typeof token.tokenSub === "string" && token.tokenSub
				? { tokenSub: token.tokenSub }
				: {}),
			...(Number.isSafeInteger(Number(token.accessTokenExpiry)) &&
			Number(token.accessTokenExpiry) > 0
				? { expiresAt: Number(token.accessTokenExpiry) }
				: {}),
			scopes: token.scopes as string[] | undefined,
		};
	};
	try {
		const exact = await lookup(selection.scopes);
		if (!selection.scopes?.length) return exact;
		const activated =
			"userId" in selection ? selection.activatedTokenIds : undefined;
		const usable = (token: ConnectionToken | null) =>
			tokenCoversScopes(token, selection.scopes ?? []) &&
			(!activated || (token.id !== undefined && activated.includes(token.id)));
		if (usable(exact) && !exact?.reconnectNeeded) return exact;
		// Descope keeps one sign-in per scope set and matches the requested scopes
		// exactly, so this can miss a broader sign-in or find the one a reconnect
		// replaced. The latest is still bound to the SAME account and gets the
		// same checks.
		const latest = await lookup();
		if (usable(latest)) return latest;
		return usable(exact) ? exact : null;
	} catch (error) {
		throw error instanceof ConnectionTokenLookupError
			? error
			: new ConnectionTokenLookupError(undefined, { lookupKind });
	}
}

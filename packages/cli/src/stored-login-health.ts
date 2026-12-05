import type { WorkspaceCredential } from "./credential-store";
import { decodeJwtPayload } from "./jwt-payload";

const WARNING_WINDOW_SECONDS = 10 * 24 * 60 * 60;

type SignInReason =
	| "renewal-uncertain"
	| "refresh-expired"
	| "refresh-revoked"
	| "account-mismatch";

export function storedLoginHealth(
	credential: WorkspaceCredential | null,
	now = Date.now() / 1000,
): {
	signInState: "signed-in" | "needs-sign-in" | "expiring";
	signInReason?: SignInReason;
	signInExpiresAt?: string;
} {
	const refresh = credential?.oauthTokens?.refresh_token;
	const access = credential?.oauthTokens?.access_token;
	const token = refresh || access;
	const exp = token && decodeJwtPayload(token)?.exp;
	const expires =
		typeof exp === "number" && Number.isFinite(exp)
			? exp
			: refresh
				? undefined
				: credential?.accessTokenExpiresAtSeconds;
	const expiryDate =
		expires === undefined ? undefined : new Date(expires * 1000);
	const signInExpiresAt =
		expiryDate && Number.isFinite(expiryDate.getTime())
			? expiryDate.toISOString()
			: undefined;
	const signInReason = credential?.oauthRefreshPending
		? "renewal-uncertain"
		: credential?.oauthRefreshFailure === "account-mismatch"
			? "account-mismatch"
			: expires !== undefined && expires <= now
				? "refresh-expired"
				: credential?.oauthRefreshInvalidated
					? "refresh-revoked"
					: undefined;
	return {
		signInState:
			!token || signInReason
				? "needs-sign-in"
				: expires !== undefined && expires - now <= WARNING_WINDOW_SECONDS
					? "expiring"
					: "signed-in",
		signInReason,
		signInExpiresAt,
	};
}

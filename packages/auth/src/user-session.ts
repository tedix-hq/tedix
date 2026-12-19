import {
	decodeTokenUnsafe,
	isOAuthClientToken,
	isUserToken,
	validateToken,
} from "./jwt";
import { TokenValidationError } from "./jwt-errors";
import type { DescopeEnv, JWTPayload } from "./types";

/** Only an interactive session can carry the user's full role. OAuth grants
 * go through the gateway, where the client's consented scopes are enforced. */
export async function validateUserSession(
	token: string,
	env: Pick<DescopeEnv, "DESCOPE_PROJECT_ID" | "DESCOPE_BASE_URL">,
	surface: string,
): Promise<JWTPayload & { sub: string }> {
	const payload = await validateToken(token, {
		projectId: env.DESCOPE_PROJECT_ID,
		baseUrl: env.DESCOPE_BASE_URL,
		auditClaims: { surface, expected: [env.DESCOPE_PROJECT_ID] },
	});
	// Check the original issuer of the verified token. Descope's SDK rewrites
	// app issuers to the project ID, which can also appear in an OAuth audience.
	if (
		!payload.sub ||
		!isUserToken(payload) ||
		isOAuthClientToken(decodeTokenUnsafe(token) ?? payload)
	) {
		throw new TokenValidationError(
			"Expected a user session",
			"USER_SESSION_REQUIRED",
		);
	}
	return { ...payload, sub: payload.sub };
}

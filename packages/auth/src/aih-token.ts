import { descopeAihUrl, type AihEnv } from "./aih-config.ts";
import { descopeFetch } from "./descope-fetch.ts";

export const AIH_CLIENT_ID_SECRET_NAME = "AIH_CLIENT_ID";
export const AIH_CLIENT_SECRET_SECRET_NAME = "AIH_CLIENT_SECRET";

export function aihClientSecretNames(target: string): {
	clientIdName: string;
	clientSecretName: string;
} {
	const suffix = target
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	if (!suffix) {
		return {
			clientIdName: AIH_CLIENT_ID_SECRET_NAME,
			clientSecretName: AIH_CLIENT_SECRET_SECRET_NAME,
		};
	}
	return {
		clientIdName: `${AIH_CLIENT_ID_SECRET_NAME}_${suffix}`,
		clientSecretName: `${AIH_CLIENT_SECRET_SECRET_NAME}_${suffix}`,
	};
}

export interface AihAccessToken {
	accessToken: string;
	expiresIn: number; // seconds
}

/** Public client-credentials endpoint where an AIH M2M client mints its own token. */
export function aihClientCredentialsTokenUrl(
	env: Pick<AihEnv, "DESCOPE_BASE_URL">,
): string {
	return descopeAihUrl(env, "/oauth2/v1/apps/token");
}

async function readDescopeErrorBody(response: Response): Promise<string> {
	return response.text().catch(() => "(no body)");
}

/**
 * Exchange client_id + client_secret for a short-lived AIH access token.
 * Uses client_credentials grant — no user consent; AIH policies still apply.
 * The token's `aud` claim includes the MCP server URL.
 */
export async function exchangeAihClientCredentials(
	env: Pick<AihEnv, "DESCOPE_PROJECT_ID" | "DESCOPE_BASE_URL">,
	resource: string,
	clientId: string,
	clientSecret: string,
): Promise<AihAccessToken> {
	const body = new URLSearchParams({
		grant_type: "client_credentials",
		client_id: clientId,
		client_secret: clientSecret,
		resource,
	});

	const response = await descopeFetch(
		aihClientCredentialsTokenUrl(env),
		{
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body: body.toString(),
		},
		// client_credentials token issuance is stateless-safe to retry: an extra
		// issued token has no side effect. Marking it idempotent unlocks
		// descopeFetch's 5xx/timeout retries (non-idempotent calls retry 429 only).
		{ idempotent: true },
	);

	if (!response.ok) {
		const responseBody = await readDescopeErrorBody(response);
		throw new Error(
			`AIH token exchange failed [${response.status} ${response.statusText}]: ${responseBody}`,
		);
	}

	const data = (await response.json()) as {
		access_token?: string;
		expires_in?: number;
		token_type?: string;
	};

	if (!data.access_token) {
		throw new Error(`AIH token exchange response missing access_token`);
	}

	if (
		!Number.isInteger(data.expires_in) ||
		typeof data.expires_in !== "number" ||
		data.expires_in <= 0
	)
		throw new Error("AIH token exchange expires_in must be a positive integer");
	return {
		accessToken: data.access_token,
		expiresIn: data.expires_in,
	};
}

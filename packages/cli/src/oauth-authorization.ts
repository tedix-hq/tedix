import type { StoredOAuthTokens } from "@modelcontextprotocol/client";
import {
	TEDIX_CLI_OAUTH_REDIRECT_URI,
	encodeTedixCliOAuthRelayState,
} from "@tedix/auth/oauth-client-registration";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";
import { openWithSystem } from "./open";

export function openBrowser(
	url: string,
	platform?: NodeJS.Platform,
	exec?: Parameters<typeof openWithSystem>[2],
): void {
	// The desktop app shows the address to copy in case no browser opens.
	if (process.env.TEDIX_DESKTOP_APP === "1") console.error(url);
	if (!openWithSystem(url, platform, exec))
		console.error(`Open this URL to log in:\n${url}`);
}

export function accessTokenExpiresAtSeconds(
	tokens: StoredOAuthTokens,
): number | undefined {
	const duration = tokens.expires_in;
	const fallback =
		typeof duration === "number" && Number.isFinite(duration) && duration >= 0
			? Math.floor(Date.now() / 1000) + duration
			: undefined;
	const exp = tokens.access_token
		? decodeUnverifiedJwtClaims(tokens.access_token)?.exp
		: undefined;
	return typeof exp === "number" && Number.isFinite(exp) ? exp : fallback;
}

export function prepareTedixCliAuthorization(input: {
	authorizationUrl: URL;
	expectedState: string;
	loopbackPort: number;
}): { authorizationUrl: URL; expectedState: string } {
	const authorizationUrl = new URL(input.authorizationUrl);
	const expectedState = encodeTedixCliOAuthRelayState(
		input.expectedState,
		input.loopbackPort,
	);
	authorizationUrl.searchParams.set("state", expectedState);
	authorizationUrl.searchParams.set(
		"redirect_uri",
		TEDIX_CLI_OAUTH_REDIRECT_URI,
	);
	return { authorizationUrl, expectedState };
}

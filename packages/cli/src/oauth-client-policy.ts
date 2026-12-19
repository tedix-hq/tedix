import { TEDIX_CLI_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import { isTedixHostedMcpUrl } from "./oauth-scope-selection";

export function usesRetiredTedixOAuthClient(input: {
	mcpUrl: string;
	storedClientId?: string;
	expectedClientId?: string;
}): boolean {
	return (
		isTedixHostedMcpUrl(input.mcpUrl) &&
		Boolean(input.storedClientId) &&
		input.storedClientId !==
			(input.expectedClientId ?? TEDIX_CLI_OAUTH_CLIENT_ID)
	);
}

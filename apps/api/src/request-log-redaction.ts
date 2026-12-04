const OAUTH_CALLBACK_QUERY =
	/((?:\/oauth\/mcp|\/auth\/oidc)\/callback|\/poppy\/issuer\/[a-z0-9-]+\/authorize)\?[^\s]*/g;

/** Remove provider codes and sealed state from Hono's request log line. */
export function redactRequestLogMessage(message: string): string {
	return message.replace(OAUTH_CALLBACK_QUERY, "$1?[query-redacted]");
}

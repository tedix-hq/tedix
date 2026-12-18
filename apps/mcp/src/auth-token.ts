import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";

export function readAuthHeader(headers: Headers): string | null {
	const authorization = headers.get("Authorization");
	if (authorization !== null) return authorization;
	const apiKey = headers.get("X-API-Key");
	return apiKey ? `Bearer ${apiKey}` : null;
}

export function parseBearerToken(header: string | null): string | undefined {
	return header?.match(/^Bearer\s+(.+)$/i)?.[1];
}

/** Classify the token for verifier selection; this does not verify claims. */
export function isExchangedToken(token: string): boolean {
	return decodeTokenUnsafe(token)?.iss === "tedix:token-exchange";
}

/**
 * Browser sessions may cross into the MCP edge only through a Worker service
 * binding. Public ingress strips the service-binding marker.
 */
export function isTrustedBrowserBridge(headers: Headers): boolean {
	return (
		headers.get("X-Tedix-Browser-Bridge") === "true" &&
		isServiceBinding(headers)
	);
}

/** Keep the selected bearer without forwarding a redundant bootstrap secret. */
export function stripRedundantApiKeyHeader(request: Request): Request {
	if (
		!request.headers.has("Authorization") ||
		!request.headers.has("X-API-Key")
	)
		return request;
	const headers = new Headers(request.headers);
	headers.delete("X-API-Key");
	return new Request(request, { headers, signal: request.signal });
}

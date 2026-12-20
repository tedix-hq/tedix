import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import {
	extractBearerToken,
	extractWebSocketBearerToken,
} from "@tedix/worker-kit/request-auth";

const GATEWAY_COOKIE_NAME = "tedix_gateway_token";

export function unauthorized(hostname: string, message: string): Response {
	return new Response(JSON.stringify({ error: "Unauthorized", message }), {
		status: 401,
		headers: {
			"Content-Type": "application/json",
			"WWW-Authenticate": buildWwwAuthenticate(
				hostname,
				"invalid_token",
				message,
			),
		},
	});
}

function gatewayCookieNameForTediSlug(slug: string | null | undefined): string {
	const normalized = (slug ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return normalized
		? `${GATEWAY_COOKIE_NAME}_${normalized}`
		: GATEWAY_COOKIE_NAME;
}

export function extractAcpToken(request: Request, slug: string): string | null {
	const bearer = extractBearerToken(request.headers.get("Authorization"));
	if (bearer) return bearer;

	const url = new URL(request.url);
	const queryToken =
		url.searchParams.get("jwt") ?? url.searchParams.get("token");
	if (queryToken) return queryToken;

	const wsToken = extractWebSocketBearerToken(
		request.headers.get("Sec-WebSocket-Protocol"),
	);
	if (wsToken) return wsToken;

	return readFirstCookie(request.headers.get("Cookie"), [
		gatewayCookieNameForTediSlug(slug),
		GATEWAY_COOKIE_NAME,
		"id_token",
		"gateway_token",
	]);
}

function readFirstCookie(
	cookieHeader: string | null,
	names: readonly string[],
): string | null {
	if (!cookieHeader) return null;
	const cookieMap = new Map<string, string>();
	for (const part of cookieHeader.split(";")) {
		const [rawName, ...rawValue] = part.trim().split("=");
		if (!rawName || rawValue.length === 0) continue;
		cookieMap.set(rawName, rawValue.join("="));
	}
	for (const name of names) {
		const value = cookieMap.get(name);
		if (!value) continue;
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	}
	return null;
}

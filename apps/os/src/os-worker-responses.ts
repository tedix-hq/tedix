/**
 * Applied to every response, including asset hits. `public/_headers` covers
 * only assets served directly, which is no longer the path requests take.
 */
const SECURITY_HEADERS: readonly (readonly [string, string])[] = [
	["X-Content-Type-Options", "nosniff"],
	["X-Frame-Options", "DENY"],
	["Referrer-Policy", "strict-origin-when-cross-origin"],
	["X-Robots-Tag", "noindex, nofollow, noarchive"],
	["Cache-Control", "private, no-store"],
];

export function withSecurityHeaders(
	response: Response,
	framePolicy: "DENY" | "SAMEORIGIN" = "DENY",
): Response {
	// Worker-owned responses have mutable headers. Keep them intact so the
	// runtime's distinct Set-Cookie fields survive; reconstructing a Headers
	// object can coalesce those fields at the edge and silently discard all but
	// one browser cookie. Asset/fetch responses may be immutable, so clone only
	// on that path.
	try {
		for (const [name, value] of SECURITY_HEADERS) {
			response.headers.set(
				name,
				name === "X-Frame-Options" ? framePolicy : value,
			);
		}
		if (framePolicy === "SAMEORIGIN") {
			response.headers.set("Content-Security-Policy", "frame-ancestors 'self'");
		}
		return response;
	} catch {
		const headers = new Headers(response.headers);
		for (const [name, value] of SECURITY_HEADERS) {
			headers.set(name, name === "X-Frame-Options" ? framePolicy : value);
		}
		if (framePolicy === "SAMEORIGIN") {
			headers.set("Content-Security-Policy", "frame-ancestors 'self'");
		}
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}
}

export function isDocumentNavigation(request: Request): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") return false;
	return (
		request.headers.get("Sec-Fetch-Dest") === "document" ||
		(request.headers.get("Accept") ?? "").includes("text/html")
	);
}

/**
 * Tedix for Mac is supported from 0.1.121, the first release after 15 December
 * 2026. An older app gets this page in place of Tedix OS, because its own pages
 * are already shipped. 0.1.0 is a build from source and is never refused.
 */
export function oldDesktopAppPage(request: Request): Response | undefined {
	const agent = request.headers.get("User-Agent") ?? "";
	const patch = Number(/TedixDesktop\/0\.1\.(\d+)/.exec(agent)?.[1]);
	if (!agent.includes("Macintosh") || !(patch > 0 && patch < 121)) return;
	const download = "https://downloads.tedix.dev/desktop/latest/Tedix-darwin";
	return withSecurityHeaders(
		new Response(
			`<!doctype html><meta charset="utf-8"><title>Install the current Tedix app</title>
<body style="font:16px/1.5 system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>Install the current Tedix app</h1>
<p>This version of Tedix for Mac is too old to use. Download the current app and drag it onto Applications, replacing this one.</p>
<p><a href="${download}-arm64.dmg" target="_blank">Download for Mac with Apple chip</a><br>
<a href="${download}-x64.dmg" target="_blank">Download for Mac with Intel chip</a></p>
<p>Installing it deletes none of your files. You may need to sign in again.</p>`,
			{ headers: { "Content-Type": "text/html; charset=utf-8" } },
		),
	);
}

export function refuse(status: number, reason: string): Response {
	return withSecurityHeaders(
		new Response(`${reason}\n`, {
			status,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		}),
	);
}

/** The oRPC transport paths this Worker proxies. */
export function isOrpcTransportPath(pathname: string): boolean {
	return (
		pathname.startsWith("/api/rpc/") || pathname.startsWith("/cli/api/rpc/")
	);
}

/**
 * Refuse an API request in the shape its CLIENT can actually parse.
 *
 * `/api/rpc/*` is an oRPC transport: the client parses the body as an oRPC
 * error envelope. A `text/plain` refusal therefore never reaches the caller as
 * its reason — it surfaces as "Malformed Orpc Error Response", so a 401, a 404
 * and a 503 all look identical and unactionable.
 *
 * That masking has real cost. A broken cookie handoff on the first-organization
 * bootstrap presented to the user only as a generic `session_unavailable`
 * redirect, because the 401 this Worker returned could not be read by the
 * caller that had to report it.
 *
 * The envelope mirrors what `apps/api` itself returns for the same condition —
 * verified against a live 401 from `api.tedix.dev`, which is
 * `{"json":{"defined":true,"code":"UNAUTHORIZED","message":…}}` —
 * so the client parses a proxy refusal exactly as it parses an origin one.
 */
export function refuseApi(
	url: URL,
	status: number,
	code: string,
	reason: string,
): Response {
	if (!isOrpcTransportPath(url.pathname)) return refuse(status, reason);
	return withSecurityHeaders(
		new Response(
			JSON.stringify({
				json: { defined: true, code, message: reason },
			}),
			{
				status,
				headers: { "Content-Type": "application/json; charset=utf-8" },
			},
		),
	);
}

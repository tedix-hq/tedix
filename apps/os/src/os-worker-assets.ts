import { resolveProductSession } from "@tedix/auth/product-session-cookies";
import type { OsTenantRoute } from "@/shared/os-tenant";
import {
	fetchSharePreview,
	injectSharePreview,
	SHARE_PREVIEW_IMAGE_PATH,
} from "./share-preview";
import { OS_BROKER_SESSION_COOKIE } from "./auth/session-broker";
import { injectWebMcpBridge } from "./webmcp/bridge-injection";
import {
	withSecurityHeaders,
	isDocumentNavigation,
	oldDesktopAppPage,
} from "./os-worker-responses";
import { productSessionMatchesTenant } from "./os-worker-sessions";
import type { OsRouterEnv } from "./worker";

/** The share-link guest's document and the API calls it makes without an account. */
const GUEST_DOCUMENT_PATH = "/guest";
/** A chat guest link; its secret sits after "#". */
const GUEST_CHAT_DOCUMENT_PATH = "/guest-chat";
/**
 * A permanent share address: `/s/<22-char id>`, with an optional readable
 * suffix that is ignored. The page mounts for a signed-out visitor; the open
 * call decides whether the link needs a signed-in person.
 */
const SHARE_DOCUMENT_PATH = /^\/s\/([A-Za-z0-9]{22})(?:\/[^/]*)?$/;
/** `/s/<id>?sign-in`: the share page asking for this host's sign-in. */
const SHARE_SIGN_IN_PARAM = "sign-in";
/** A gallery blueprint's shareable landing page and the one public read it makes. */
const BLUEPRINT_DOCUMENT_PATH = /^\/blueprint\/[0-9a-f-]{36}$/i;

const BUILD_ASSET_CACHE = "private, max-age=31536000, immutable";

/** Only the flat, content-hashed client files published before activation. */
const HASHED_BUILD_ASSET =
	/^\/assets\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]{8,}\.(js|css|woff2)$/;

/**
 * The script or style as the build compressed it, for a browser that reads
 * Brotli. Null when this version has no such file.
 */
async function compressedBuildAsset(
	request: Request,
	env: OsRouterEnv,
	url: URL,
): Promise<Response | null> {
	const kind = /\.(js|css)$/.exec(url.pathname)?.[1];
	// Cloudflare rewrites the header and keeps the browser's own value in `cf`.
	const { cf } = request as Request & {
		cf?: { clientAcceptEncoding?: unknown };
	};
	const accepts =
		cf?.clientAcceptEncoding ?? request.headers.get("Accept-Encoding");
	if (
		!kind ||
		request.method !== "GET" ||
		typeof accepts !== "string" ||
		!/\bbr\b/.test(accepts)
	)
		return null;
	const file = await env.ASSETS.fetch(
		new Request(new URL(`${url.pathname}.br`, url.origin)),
	).catch(() => null);
	// An unknown path answers with the page.
	if (
		file?.status !== 200 ||
		file.headers.get("Content-Type")?.includes("text/html")
	) {
		await file?.body?.cancel();
		return null;
	}
	// Workers: the body is already compressed, send it as it is.
	const init: ResponseInit & { encodeBody: "manual" } = {
		encodeBody: "manual",
		headers: {
			"Content-Encoding": "br",
			"Content-Type": `text/${kind === "css" ? "css" : "javascript"}; charset=utf-8`,
			Vary: "Accept-Encoding",
		},
	};
	const response = withSecurityHeaders(new Response(file.body, init));
	if (!url.search) response.headers.set("Cache-Control", BUILD_ASSET_CACHE);
	return response;
}

function missingBuildAsset(): Response {
	return withSecurityHeaders(
		new Response("Not found\n", {
			status: 404,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		}),
	);
}

export async function serveOsAsset({
	request,
	env,
	url,
	tenant,
	hostTenantId,
	oidcOrganization,
	agentDocument,
	agentDocumentExecutionId,
	customSlug,
	gadgetTiming,
}: {
	request: Request;
	env: OsRouterEnv;
	url: URL;
	tenant: OsTenantRoute;
	hostTenantId: string | null;
	oidcOrganization: boolean;
	agentDocument: boolean;
	agentDocumentExecutionId: string | null;
	customSlug: string | undefined;
	gadgetTiming?: boolean;
}): Promise<Response> {
	const oldApp = isDocumentNavigation(request) && oldDesktopAppPage(request);
	if (oldApp) return oldApp;
	const isSandboxProxy =
		url.pathname === "/sandbox_proxy" || url.pathname === "/sandbox_proxy.html";
	// A tenant document needs this host's product session or the verified,
	// agent path above. The API and gateway authorize each data call.
	if (
		tenant.kind === "tenant" &&
		hostTenantId &&
		isDocumentNavigation(request) &&
		!agentDocument &&
		// This static relay holds no tenant data. Guest apps need it before any
		// account session; their data calls still require the share capability.
		!isSandboxProxy &&
		// The guest document holds no tenant data. Its calls carry the share session.
		url.pathname !== GUEST_DOCUMENT_PATH &&
		url.pathname !== GUEST_CHAT_DOCUMENT_PATH &&
		// The default browser must read and clear Desktop's fragment before
		// the broker navigates away. This document reads no tenant data.
		url.pathname !== "/oauth/desktop" &&
		// The desktop app finishes a browser sign-in by loading `/login` with a
		// one-time token after "#", which never reaches this server. Sending
		// that load to the sign-in bounce drops the token and leaves the person
		// on the sign-in form. The page holds no organization data; without a
		// token it goes to "/" and so back through this gate.
		!(
			url.pathname === "/login" &&
			request.headers.get("User-Agent")?.includes("TedixDesktop/")
		) &&
		// A permanent share address likewise mounts signed-out; its open call
		// answers whether the link needs sign-in on this host. The page asks for
		// that sign-in with `?sign-in`, which takes the ordinary gate below and
		// returns to the same address.
		!(
			SHARE_DOCUMENT_PATH.test(url.pathname) &&
			!url.searchParams.has(SHARE_SIGN_IN_PARAM)
		) &&
		// A shared blueprint page holds no tenant data; its install action is
		// what asks the visitor to sign in.
		!BLUEPRINT_DOCUMENT_PATH.test(url.pathname) &&
		// The share preview picture is one fixed image with no tenant data;
		// link-preview crawlers fetch it without an account.
		url.pathname !== SHARE_PREVIEW_IMAGE_PATH &&
		!(await (
			await import("./auth/oidc")
		).oidcSessionMatchesTenant(request, env.API_SERVICE, hostTenantId)) &&
		!productSessionMatchesTenant(
			resolveProductSession(
				request.headers.get("cookie"),
				OS_BROKER_SESSION_COOKIE,
			),
			hostTenantId,
		)
	) {
		if (oidcOrganization)
			return withSecurityHeaders(
				Response.redirect(
					new URL(
						`/auth/oidc/start?organization=${encodeURIComponent(hostTenantId)}`,
						url.origin,
					),
					302,
				),
			);
		// A failed broker callback deliberately returns to the fixed product
		// recovery document with an error. Let that one document mount the login
		// UI; redirecting it immediately would create an unbounded recovery loop.
		// Redirect to the same-origin bounce document rather than to `start`
		// directly: a 302 preserves the navigation's original provenance, and a
		// visitor following a link from Slack or email would otherwise reach the
		// same-origin-gated start verb cross-site and see a bare 403.
		if (!url.searchParams.has("error")) {
			const bounce = new URL("/auth/session-broker/continue", url.origin);
			bounce.searchParams.set("redirect_to", `${url.pathname}${url.search}`);
			return withSecurityHeaders(Response.redirect(bounce, 302));
		}
	}

	let assetRequest = request;
	if (agentDocument) {
		const headers = new Headers(request.headers);
		headers.delete("Authorization");
		headers.delete("Cookie");
		assetRequest = new Request(request, { headers });
	}
	const isHashedBuildAsset = HASHED_BUILD_ASSET.test(url.pathname);
	if (isHashedBuildAsset) {
		const compressed = await compressedBuildAsset(request, env, url);
		if (compressed) return compressed;
	}
	let asset: Response | undefined;
	try {
		asset = await env.ASSETS.fetch(assetRequest);
	} catch (error) {
		if (!isHashedBuildAsset) throw error;
	}
	// During propagation either version can receive the other build's imports.
	// Only read published assets, never a document, cookie or tenant object.
	if (
		!asset ||
		(isHashedBuildAsset &&
			(asset.status === 404 ||
				(asset.ok && asset.headers.get("Content-Type")?.includes("text/html"))))
	) {
		if (
			!env.OS_SCRIPTS ||
			(request.method !== "GET" && request.method !== "HEAD") ||
			!isHashedBuildAsset
		)
			return missingBuildAsset();
		const stored = await env.OS_SCRIPTS.get(url.pathname.slice(1)).catch(
			() => null,
		);
		if (!stored) return missingBuildAsset();
		const contentType = url.pathname.endsWith(".woff2")
			? "font/woff2"
			: url.pathname.endsWith(".css")
				? "text/css; charset=utf-8"
				: "text/javascript; charset=utf-8";
		asset = new Response(request.method === "HEAD" ? null : stored.body, {
			headers: { "Content-Type": contentType },
		});
	}
	// authz: public Static install metadata contains no tenant data; ordinary host gates above still apply.
	if (
		url.pathname === "/manifest.webmanifest" &&
		asset.ok &&
		asset.headers.get("Content-Type")?.split(";")[0] !== "text/html"
	) {
		const manifest = new Response(asset.body, asset);
		manifest.headers.set("Content-Type", "application/manifest+json");
		return withSecurityHeaders(manifest);
	}
	// The shell document gets the shared WebMCP bridge tag appended into <head>
	// on tenant hosts — after header stamping, which
	// HTMLRewriter's transform preserves. The sandbox proxy is exempt: widget
	// guests run on a null origin, where the injected module script dies on
	// CORS and has no business running anyway.
	const stamped = withSecurityHeaders(
		asset,
		isSandboxProxy ? "SAMEORIGIN" : "DENY",
	);
	if (agentDocumentExecutionId)
		stamped.headers.set(
			"X-Tedix-Gateway-Execution-Id",
			agentDocumentExecutionId,
		);
	// Build hashes change with the bytes. Cache only static code in this browser;
	// shell documents, API responses, missing assets and cookies stay no-store.
	const assetType = stamped.headers.get("Content-Type")?.split(";")[0]?.trim();
	if (
		(request.method === "GET" || request.method === "HEAD") &&
		stamped.status === 200 &&
		!stamped.headers.has("Set-Cookie") &&
		!url.search &&
		isHashedBuildAsset &&
		(assetType === "text/javascript" ||
			assetType === "application/javascript" ||
			assetType === "text/css" ||
			assetType === "font/woff2")
	) {
		stamped.headers.set("Cache-Control", BUILD_ASSET_CACHE);
	}
	if (isSandboxProxy) return stamped;
	// A share address carries its link preview in the document itself, so a
	// chat app or social site can show it without running the page.
	const shareId = SHARE_DOCUMENT_PATH.exec(url.pathname)?.[1];
	const page =
		shareId &&
		tenant.kind === "tenant" &&
		hostTenantId &&
		request.method === "GET" &&
		stamped.status === 200 &&
		!url.searchParams.has(SHARE_SIGN_IN_PARAM)
			? injectSharePreview(
					stamped,
					await fetchSharePreview(env.API_SERVICE, shareId, hostTenantId),
					url,
				)
			: stamped;
	return injectWebMcpBridge(page, tenant.kind, customSlug, gadgetTiming);
}

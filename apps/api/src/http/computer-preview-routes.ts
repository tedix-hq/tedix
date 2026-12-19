import type { Context, Hono } from "hono";
import { base64UrlEncode, extractTokenFromCookie } from "@tedix/auth/utils";
import { readTextCapped } from "@tedix/worker-kit/capped-body";
import {
	deriveHkdfHmacKey,
	hmacSha256,
	timingSafeEqual,
} from "@tedix/worker-kit/crypto";
import { resolveUntrustedContentOrigin } from "../lib/untrusted-origin";
import { tediHost } from "../lib/platform-hosts";

type PreviewContext = Context<{ Bindings: CloudflareEnv }>;
const cookieName = "__Secure-tedix-preview";
const pathPattern =
	/^\/computer-preview\/(open|view)\/([a-zA-Z0-9_-]{1,128})\/([a-zA-Z0-9_-]{1,128})\/([a-zA-Z0-9_-]{1,200})\/([a-f0-9-]{36})(\/.*)?$/;

// A hung preview server must not hold the browser request open until the platform limit.
const upstreamTimeoutMs = 30_000;

const noStore = {
	"Cache-Control": "private, no-store",
	"Cross-Origin-Opener-Policy": "same-origin",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};

function refuse(status: number, message: string) {
	return new Response(message, { status, headers: noStore });
}

async function signature(
	secret: string,
	purpose: "open" | "view",
	audience: string,
	expiry: number,
) {
	const key = await deriveHkdfHmacKey(secret, "tedix-computer-preview:v1");
	return base64UrlEncode(
		await hmacSha256(key, `${purpose}|${audience}|${expiry}`),
	);
}

function nowSeconds() {
	return Math.floor(Date.now() / 1000);
}

async function verify(
	secret: string,
	purpose: "open" | "view",
	audience: string,
	token: string | null,
) {
	const match = token?.match(/^(\d{1,12})\.([a-zA-Z0-9_-]{43})$/);
	if (!match) return null;
	const expiry = Number(match[1]);
	return expiry > nowSeconds() &&
		timingSafeEqual(
			match[2]!,
			await signature(secret, purpose, audience, expiry),
		)
		? expiry
		: null;
}

async function authorizeBrowser(c: PreviewContext, orgId: string) {
	const { OIDC_SESSION_COOKIE } = await import("@tedix/auth/oidc-cookies");
	const oidc = extractTokenFromCookie(
		c.req.header("Cookie"),
		OIDC_SESSION_COOKIE,
	);
	if (oidc) {
		const { createContext } = await import("../rpc/context");
		const { resolveOidcUser } = await import("../oidc-login");
		const identity = await resolveOidcUser(
			createContext(c.req.raw, c.env),
			oidc,
		).catch(() => null);
		return identity?.session.organizationId === orgId &&
			(identity.member.role === "owner" || identity.member.role === "admin")
			? identity.session.expiresAt
			: null;
	}
	const token = extractTokenFromCookie(c.req.header("Cookie"), "DS");
	if (!token) return null;
	const { validateUserSession } = await import("@tedix/auth/user-session");
	const user = await validateUserSession(
		token,
		c.env,
		"api:computer-preview",
	).catch(() => null);
	if (!user) return null;
	const { coreDb } = await import("@tedix/db/core-store/scope");
	const { getMemberAccessByUserId } =
		await import("@tedix/db/queries/member-reads");
	const member = await getMemberAccessByUserId(coreDb(c.env), orgId, user.sub);
	return member?.status === "active" &&
		(member.role === "owner" || member.role === "admin")
		? user.exp
		: null;
}

function formPage(action: string, grant: string) {
	const nonce = crypto.randomUUID();
	// The action is a configured HTTPS origin plus validated path segments.
	return new Response(
		`<!doctype html><meta charset="utf-8"><title>Computer preview</title>` +
			`<form method="post" action="${action}">` +
			`<input type="hidden" name="grant" value="${grant}">` +
			`<button>Open preview</button></form>` +
			`<script nonce="${nonce}">document.forms[0].submit()</script>`,
		{
			headers: {
				...noStore,
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action ${new URL(action).origin}; script-src 'nonce-${nonce}'`,
			},
		},
	);
}

function previewResponse(
	upstream: Response,
	prefix: string,
	path: string,
	origin: string,
	method: string,
) {
	const headers = new Headers(noStore);
	for (const name of ["Content-Type", "Content-Encoding", "Content-Language"]) {
		const value = upstream.headers.get(name);
		if (value) headers.set(name, value);
	}
	// Keep the origin for authenticated relative assets, but disable active
	// content: multiple previews share this cookie-isolated host.
	headers.set(
		"Content-Security-Policy",
		"sandbox allow-same-origin; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	);
	headers.set("Cross-Origin-Resource-Policy", "same-origin");
	const location = upstream.headers.get("Location");
	if (upstream.status >= 300 && upstream.status < 400 && location) {
		const target = URL.parse(location, `http://localhost${path}`);
		if (target?.origin !== "http://localhost") {
			void upstream.body?.cancel().catch(() => undefined);
			return refuse(502, "Preview redirected outside the server");
		}
		headers.set(
			"Location",
			`${origin}${prefix}${target.pathname}${target.search}${target.hash}`,
		);
	}
	return new Response(method === "HEAD" ? null : upstream.body, {
		status: upstream.status,
		headers,
	});
}

async function handleComputerPreview(c: PreviewContext) {
	const url = new URL(c.req.url);
	const match = url.pathname.match(pathPattern);
	if (!match) return refuse(404, "Preview not found");
	const [, mode, orgId, tediId, leaseId, previewId, subpath] = match;
	const isolation = resolveUntrustedContentOrigin(c.env);
	const secret = c.env.SECRETS_MASTER_KEY;
	const prefix = `/computer-preview/view/${orgId}/${tediId}/${leaseId}/${previewId}`;
	if (
		isolation.state !== "configured" ||
		!isolation.origin.startsWith("https://") ||
		!secret
	)
		return refuse(503, "Computer preview hosting is unavailable");
	const audience = isolation.origin + prefix;

	if (mode === "open") {
		if (
			c.req.method !== "GET" ||
			subpath ||
			url.origin === isolation.origin ||
			url.origin !== "https://api"
		)
			return refuse(404, "Preview not found");
		const sessionExpiry = await authorizeBrowser(c, orgId!);
		if (!sessionExpiry)
			return refuse(
				403,
				"Sign in as an organization owner or admin to open this preview",
			);
		const expiry = Math.min(nowSeconds() + 120, sessionExpiry);
		const grant = `${expiry}.${await signature(secret, "open", audience, expiry)}`;
		return formPage(audience, grant);
	}
	if (url.origin !== isolation.origin) return refuse(404, "Preview not found");
	if (!subpath && c.req.method === "POST") {
		// Browser form navigation sends a small URL-encoded grant, never a Tedix cookie.
		const form = await readTextCapped(c.req.raw, 256);
		if (!form) return refuse(400, "Invalid preview grant");
		const grant = new URLSearchParams(form).get("grant");
		const grantExpiry = await verify(secret, "open", audience, grant);
		if (!grantExpiry) return refuse(403, "Invalid or expired preview grant");
		// The isolated browser session is short-lived. Reopen the original link
		// to refresh it with a current Tedix sign-in.
		const expiry = grantExpiry;
		const session = `${expiry}.${await signature(secret, "view", audience, expiry)}`;
		return new Response(null, {
			status: 303,
			headers: {
				...noStore,
				Location: `${audience}/`,
				"Set-Cookie": `${cookieName}=${session}; Secure; HttpOnly; SameSite=Lax; Path=${prefix}/; Max-Age=${expiry - nowSeconds()}`,
			},
		});
	}
	if (!subpath || !["GET", "HEAD"].includes(c.req.method))
		return refuse(404, "Preview not found");
	const session = extractTokenFromCookie(c.req.header("Cookie"), cookieName);
	if (!(await verify(secret, "view", audience, session)))
		return refuse(
			403,
			"Open the original Computer preview link to view this page",
		);

	const { coreDb } = await import("@tedix/db/core-store/scope");
	const { getTediByIdForOrganization } =
		await import("@tedix/db/queries/tedi-reads");
	const tedi = await getTediByIdForOrganization(coreDb(c.env), tediId!, orgId!);
	if (!tedi?.slug || !c.env.TEDI_SERVICE)
		return refuse(404, "Preview not found");
	const path = subpath + url.search;
	let upstream: Response;
	try {
		upstream = await c.env.TEDI_SERVICE.fetch(
			new Request("https://tedi/api/admin/workstation/preview/browse", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
					"X-Tedix-Host": tediHost(c.env, tedi.slug),
					"X-Tedix-Org-Id": orgId!,
					"X-Tedix-Tedi-Id": tedi.id,
					"X-Tedix-Workstation": "true",
				},
				body: JSON.stringify({
					leaseId,
					previewId,
					path,
					method: c.req.method,
				}),
				signal: AbortSignal.timeout(upstreamTimeoutMs),
			}),
		);
	} catch (error) {
		if (error instanceof Error && error.name === "TimeoutError")
			return refuse(504, "Preview server is not responding");
		throw error;
	}
	if (upstream.headers.get("X-Tedix-Computer-Preview") !== "true") {
		await upstream.body?.cancel();
		return upstream.status === 404
			? refuse(404, "Preview is no longer available")
			: refuse(502, "Preview server is not responding");
	}
	return previewResponse(
		upstream,
		prefix,
		path,
		isolation.origin,
		c.req.method,
	);
}

export function registerComputerPreviewRoutes(
	app: Hono<{ Bindings: CloudflareEnv }>,
) {
	app.all("/computer-preview/*", handleComputerPreview);
}

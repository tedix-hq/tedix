import { validateToken } from "@tedix/auth/jwt";
import {
	mountSessionBroker,
	PRODUCT_SESSION_BROKER_POLICIES,
} from "@tedix/auth/mount-session-broker";
import { resolveProductSession } from "@tedix/auth/product-session-broker";
import type {
	SessionBrokerCustomHost,
	SessionBrokerRpc,
} from "@tedix/auth/session-broker";
import type { resolveOsTenant } from "@/shared/os-tenant";
import {
	isOsBrokerSessionRenewalDue,
	OS_BROKER_RENEW_PATH,
} from "./broker-session.shared";

export const OS_BROKER_SESSION_COOKIE =
	PRODUCT_SESSION_BROKER_POLICIES.os.productCookie;
export const CLI_BROKER_SESSION_COOKIE =
	PRODUCT_SESSION_BROKER_POLICIES.cli.productCookie;
export const CLI_BROKER_CORRELATION_COOKIE =
	PRODUCT_SESSION_BROKER_POLICIES.cli.correlationCookie;

export interface OsSessionBrokerEnv {
	CLI_SESSION_BROKER?: SessionBrokerRpc;
	DESCOPE_PROJECT_ID?: string;
	/** Exact launcher origin projected from the installation manifest. */
	OS_URL?: string;
	OS_SESSION_BROKER?: SessionBrokerRpc;
}

const DESCOPE_TENANT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

function redirectPath(value: string | null, origin: string): string {
	if (
		!value?.startsWith("/") ||
		value.startsWith("//") ||
		value.includes("\\")
	) {
		return "/";
	}
	try {
		const parsed = new URL(value, origin);
		// "/.//evil.example" normalises to a `//host` path; never return one.
		return parsed.origin === origin &&
			!parsed.hash &&
			!parsed.pathname.startsWith("//")
			? `${parsed.pathname}${parsed.search}`
			: "/";
	} catch {
		return "/";
	}
}

function expireCookie(name: string): string {
	return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Lax`;
}

async function status(
	request: Request,
	env: OsSessionBrokerEnv,
	productCookie: string,
	requiredTenantId: string | null,
	cli: boolean,
): Promise<Response> {
	const session = resolveProductSession(
		request.headers.get("Cookie"),
		productCookie,
	);
	if (!session || !env.DESCOPE_PROJECT_ID) {
		return Response.json(
			{
				authenticated: false,
			},
			{ status: session ? 503 : 200, headers: { "Cache-Control": "no-store" } },
		);
	}
	try {
		const payload = await validateToken(session, {
			projectId: env.DESCOPE_PROJECT_ID,
			auditClaims: {
				surface: "os:session-broker",
				expected: [env.DESCOPE_PROJECT_ID],
			},
		});
		if (!payload?.sub) {
			throw new Error("Expired session");
		}
		if (
			requiredTenantId !== null &&
			(typeof payload.dct !== "string" || payload.dct !== requiredTenantId)
		) {
			return Response.json(
				{ authenticated: false, renewalRequired: true },
				{ status: 401, headers: { "Cache-Control": "no-store" } },
			);
		}
		if (cli && isOsBrokerSessionRenewalDue(payload.exp)) {
			return Response.json(
				{ authenticated: false, renewalRequired: true },
				{ status: 401, headers: { "Cache-Control": "no-store" } },
			);
		}
		return Response.json(
			{
				authenticated: true,
				...(!cli && { subject: payload.sub }),
				expiresAt: payload.exp ?? null,
				tenantId: typeof payload.dct === "string" ? payload.dct : null,
				user: {
					email: typeof payload.email === "string" ? payload.email : "",
					name:
						typeof payload.name === "string"
							? payload.name
							: typeof payload.email === "string"
								? payload.email
								: "Tedix member",
				},
			},
			{ headers: { "Cache-Control": "no-store" } },
		);
	} catch {
		return Response.json(
			{ authenticated: false },
			{ status: 401, headers: { "Cache-Control": "no-store" } },
		);
	}
}

export function isOsRenewalCallback(request: Request): boolean {
	return (
		new URL(request.url).pathname ===
			PRODUCT_SESSION_BROKER_POLICIES.os.callbackPath &&
		request.headers.get("Sec-Fetch-Dest") === "iframe"
	);
}

export async function handleOsSessionBroker(
	request: Request,
	env: OsSessionBrokerEnv,
	host: ReturnType<typeof resolveOsTenant>,
	hostTenantId: string | null,
	customHost?: SessionBrokerCustomHost,
): Promise<Response | null> {
	const url = new URL(request.url);
	const cli = url.pathname.startsWith("/cli/session-broker/");
	const prefix = cli ? "/cli/session-broker" : "/auth/session-broker";
	// authz: public — the session-broker prefix IS the login flow; each verb below establishes the session it protects.
	if (!url.pathname.startsWith(`${prefix}/`)) return null;
	if (cli && host.kind !== "launcher") {
		return new Response("Not Found\n", { status: 404 });
	}
	const productCookie = cli
		? CLI_BROKER_SESSION_COOKIE
		: OS_BROKER_SESSION_COOKIE;
	// authz: public — reports only whether the presented cookie is a valid session; 401s otherwise.
	if (url.pathname === `${prefix}/status`) {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response("Method Not Allowed\n", {
				status: 405,
				headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
			});
		}
		return status(request, env, productCookie, cli ? null : hostTenantId, cli);
	}
	const currentSubject = async () => {
		const verified = await status(
			request,
			env,
			productCookie,
			hostTenantId,
			false,
		);
		if (!verified.ok) return undefined;
		return ((await verified.json()) as { subject?: string }).subject;
	};
	const broker = cli ? env.CLI_SESSION_BROKER : env.OS_SESSION_BROKER;
	if (!broker) {
		return new Response("Session broker unavailable\n", {
			status: 503,
			headers: { "Cache-Control": "no-store" },
		});
	}
	const renewalCallback = isOsRenewalCallback(request);
	const renewalStart = url.pathname === OS_BROKER_RENEW_PATH;
	const mounted = mountSessionBroker(cli ? "cli" : "os", broker, {
		installationOsOrigin: env.OS_URL,
		customHost,
		renewal: renewalStart || renewalCallback,
	});
	// authz: public — login-flow callback: the broker verifies the one-time code and correlation cookie itself.
	if (url.pathname === `${prefix}/callback`) {
		const subject =
			renewalCallback && url.searchParams.has("code")
				? await currentSubject()
				: undefined;
		const response = await mounted.finish(request, subject);
		if (!renewalCallback || response.status !== 302) return response;
		// The parent reads its own /status after this inert document loads.
		response.headers.delete("Location");
		response.headers.set("Content-Type", "text/plain; charset=utf-8");
		return new Response("Session renewal finished.\n", {
			headers: response.headers,
		});
	}
	// authz: public — login-flow bounce: a same-origin document that navigates
	// itself to `start`, so a signed-out visitor arriving from another site
	// reaches the provenance-gated start verb with genuine same-origin headers.
	if (!cli && url.pathname === `${prefix}/continue`) {
		return mounted.continue({
			redirectPath: redirectPath(
				url.searchParams.get("redirect_to"),
				url.origin,
			),
			request,
		});
	}
	// authz: requires a verified product session and genuine same-origin frame navigation.
	if (renewalStart) {
		if (
			request.method !== "GET" ||
			request.headers.get("Sec-Fetch-Site") !== "same-origin" ||
			request.headers.get("Sec-Fetch-Dest") !== "iframe"
		) {
			return new Response(null, { status: 403 });
		}
		const subject = await currentSubject();
		if (!subject) return new Response(null, { status: 401 });
		return mounted.start({
			operation: hostTenantId ? "issue_session" : "resume_session",
			redirectPath: "/",
			renewalSubject: subject,
			request,
			tenantId: hostTenantId,
		});
	}
	// authz: public — login-flow start: same-origin checked and redirects into the central broker.
	if (url.pathname !== `${prefix}/start`) return null;
	if (url.searchParams.get("operation") === "logout") {
		const afterLogout = redirectPath(
			url.searchParams.get("redirect_to"),
			url.origin,
		);
		const response = await mounted.start({
			operation: "logout",
			// The CLI authorization page must retain its loopback callback params
			// through an account switch, otherwise signing out abandons the pending
			// terminal login. Product logout continues to land at the launcher.
			// The desktop app's sign-in page offers "Use a different account": it
			// returns there with the app's key so the next person can confirm.
			redirectPath:
				cli || afterLogout.startsWith("/auth/desktop/sign-in?")
					? afterLogout
					: "/",
			request,
			tenantId: null,
		});
		if (!cli) {
			// Both broker sessions are host-only cookies on os.tedix.dev. Logging
			// out of OS must clear a prior CLI authorization session too, otherwise
			// a later `tedix login` can silently identify as the previous user.
			response.headers.append(
				"Set-Cookie",
				expireCookie(CLI_BROKER_SESSION_COOKIE),
			);
			response.headers.append(
				"Set-Cookie",
				expireCookie(CLI_BROKER_CORRELATION_COOKIE),
			);
		}
		return response;
	}
	// The picker has already membership-validated this tenant. Selecting it here
	// establishes the central refresh family before the loopback handoff, so the
	// subsequent OAuth consent does not need to authenticate the human again.
	const cliTenantId = cli ? url.searchParams.get("tenant_id") : null;
	if (cliTenantId && !DESCOPE_TENANT_ID_PATTERN.test(cliTenantId)) {
		return new Response("Invalid CLI tenant selection\n", {
			status: 400,
			headers: { "Cache-Control": "no-store" },
		});
	}
	const tenantId = cli
		? cliTenantId
		: host.kind === "tenant"
			? hostTenantId
			: null;
	return mounted.start({
		operation: tenantId ? "issue_session" : "resume_session",
		redirectPath: redirectPath(url.searchParams.get("redirect_to"), url.origin),
		request,
		tenantId,
	});
}

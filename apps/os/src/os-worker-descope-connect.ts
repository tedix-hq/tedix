import { asRecord } from "@tedix/api-contract/utils/is-record";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import {
	canonicalizeProductSessionCookieHeader,
	resolveProductSession,
} from "@tedix/auth/product-session-cookies";
import { OS_BROKER_SESSION_COOKIE } from "./auth/session-broker";
import { base64UrlEncode } from "@tedix/auth/utils";
import { refuse } from "./os-worker-responses";
import { productSessionMatchesTenant } from "./os-worker-sessions";
import type { OsRouterEnv } from "./worker";

const OUTBOUND_APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/**
 * An outbound-connect intent never exchanges a product session code, but the
 * broker contract still requires an unpredictable correlation digest. Keep the
 * raw random value out of the request, URL, and durable intent state.
 */
async function randomOutboundStateHash(): Promise<string> {
	const state = new Uint8Array(32);
	crypto.getRandomValues(state);
	const digest = await crypto.subtle.digest("SHA-256", state);
	return `sha256-${base64UrlEncode(new Uint8Array(digest))}`;
}

type OutboundConnectBody = {
	appId: string;
	connectionInstanceId?: unknown;
	tenantId?: unknown;
	tenantLevel: boolean;
	options?: { redirectUrl?: string; scopes?: unknown };
};

function isScopeList(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= 100 &&
		value.every(
			(scope) =>
				typeof scope === "string" && scope.length > 0 && scope.length <= 2048,
		)
	);
}

/** The request's fields, or null when it names no application. */
function outboundConnectBody(value: unknown): OutboundConnectBody | null {
	const body = asRecord(value);
	if (typeof body?.appId !== "string") return null;
	const options = asRecord(body.options);
	return {
		appId: body.appId,
		connectionInstanceId: body.connectionInstanceId,
		tenantId: body.tenantId,
		tenantLevel: body.tenantLevel === true,
		options: {
			redirectUrl:
				typeof options?.redirectUrl === "string"
					? options.redirectUrl
					: undefined,
			scopes: options?.scopes,
		},
	};
}

export async function handleDescopeOutboundConnect(
	request: Request,
	env: OsRouterEnv,
	hostTenantId: string | null,
): Promise<Response> {
	if (request.method !== "POST" || !hostTenantId) {
		return refuse(
			404,
			"Outbound connections are available on organization hosts only.",
		);
	}
	if (!env.DESCOPE_PROJECT_ID) {
		return refuse(503, "Outbound connection identity is unavailable.");
	}
	const session = resolveProductSession(
		request.headers.get("Cookie"),
		OS_BROKER_SESSION_COOKIE,
	);
	if (!session || !productSessionMatchesTenant(session, hostTenantId)) {
		return refuse(401, "Authentication required.");
	}
	let body: OutboundConnectBody | null;
	try {
		body = outboundConnectBody(await request.json());
	} catch {
		return refuse(400, "Malformed outbound connection request.");
	}
	if (!body || !OUTBOUND_APP_ID_PATTERN.test(body.appId)) {
		return refuse(400, "Invalid outbound application id.");
	}
	const tenantLevel = body.tenantLevel === true;
	if (tenantLevel && body.tenantId !== hostTenantId) {
		return refuse(
			403,
			"Tenant connection target does not match this organization.",
		);
	}
	if (tenantLevel) {
		if (!env.API_SERVICE) {
			return refuse(503, "Connection authorization is unavailable.");
		}
		const cookie = canonicalizeProductSessionCookieHeader(
			request.headers.get("Cookie"),
			OS_BROKER_SESSION_COOKIE,
		);
		try {
			const context = await callRpc<{
				authority: { permissions: string[] };
			}>(
				"userSettings/getContext",
				{},
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(env.API_SERVICE),
					headers: {
						Cookie: cookie ?? "",
						"X-Tedix-Tenant-Id": hostTenantId,
					},
					timeoutMs: 5_000,
				},
			);
			if (!context.authority.permissions.includes("integrations:manage")) {
				return refuse(
					403,
					"Managing organization connections requires permission.",
				);
			}
		} catch {
			return refuse(
				403,
				"Managing organization connections requires permission.",
			);
		}
	}
	const redirectUrl = body.options?.redirectUrl;
	try {
		if (
			!redirectUrl ||
			new URL(redirectUrl).origin !== new URL(request.url).origin
		) {
			return refuse(400, "Invalid outbound connection callback.");
		}
	} catch {
		return refuse(400, "Invalid outbound connection callback.");
	}
	if (!env.OS_SESSION_BROKER) {
		return refuse(503, "Outbound connection broker is unavailable.");
	}
	// Descope's REST connect endpoint requires a refresh JWT. Product hosts
	// deliberately receive only a scoped session JWT, so the browser makes a
	// top-level handoff to auth.tedix.dev; that host alone holds the refresh
	// cookie and starts the external provider flow.
	let externalIdentifier: string | undefined;
	let outboundUserId: string | undefined;
	const requestedScopes = body.options?.scopes;
	if (requestedScopes !== undefined && !isScopeList(requestedScopes))
		return refuse(400, "Invalid consent scopes.");
	let scopes = requestedScopes;
	if (body.connectionInstanceId !== undefined) {
		if (!env.API_SERVICE)
			return refuse(503, "Account verification is unavailable.");
		try {
			const prepared = await callRpc<{
				externalIdentifier: string;
				userId: string;
				scopes: string[];
			}>(
				"connections/preparePersonalConnection",
				{
					appId: body.appId,
					connectionInstanceId: body.connectionInstanceId,
					scope: tenantLevel ? "tenant" : "user",
					scopes,
				},
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(env.API_SERVICE),
					headers: {
						Cookie:
							canonicalizeProductSessionCookieHeader(
								request.headers.get("Cookie"),
								OS_BROKER_SESSION_COOKIE,
							) ?? "",
						"X-Tedix-Tenant-Id": hostTenantId,
					},
					timeoutMs: 5000,
				},
			);
			externalIdentifier = prepared.externalIdentifier;
			outboundUserId = prepared.userId;
			scopes = prepared.scopes;
		} catch {
			return refuse(
				403,
				"This account is not available to you in this organization.",
			);
		}
	}
	const handoff = await env.OS_SESSION_BROKER.createIntent({
		operation: "outbound_connect",
		outboundAppId: body.appId,
		...(scopes?.length ? { outboundScopes: scopes } : {}),
		...(externalIdentifier
			? { outboundExternalIdentifier: externalIdentifier }
			: {}),
		...(outboundUserId ? { outboundUserId } : {}),
		redirectPath: "/oauth/callback",
		stateHash: await randomOutboundStateHash(),
		targetOrigin: new URL(request.url).origin,
		tenantId: tenantLevel ? hostTenantId : null,
	});
	return Response.json(
		{ url: handoff.authorizeUrl },
		{ headers: { "Cache-Control": "no-store" } },
	);
}

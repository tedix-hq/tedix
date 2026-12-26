import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { byIp, rateLimit } from "../middleware/rate-limit";
import {
	POPPY_CODE_GRANT,
	POPPY_DEVICE_GRANT,
	POPPY_ISSUER_PATH,
	POPPY_REFRESH_GRANT,
} from "../services/poppy-issuer-config";

const ISSUER_PATH = `${POPPY_ISSUER_PATH}/:organizationId`;
const METADATA_PATH = `/.well-known/oauth-authorization-server${ISSUER_PATH}`;
const AUTHORIZE_PATH = `${ISSUER_PATH}/authorize`;
const DEVICE_PATH = `${ISSUER_PATH}/device`;
const REQUEST_PATH = `${ISSUER_PATH}/request`;
const OAUTH_HEADERS = { "Cache-Control": "no-store", Pragma: "no-cache" };

function redirectTo(location: string) {
	return new Response(null, {
		status: 302,
		headers: {
			...OAUTH_HEADERS,
			Location: location,
			"Referrer-Policy": "no-referrer",
		},
	});
}

function oauthError(error: string, status = 400) {
	return Response.json({ error }, { status, headers: OAUTH_HEADERS });
}

export function registerPoppyIssuerRoutes(
	app: Hono<{ Bindings: CloudflareEnv }>,
) {
	app.use(
		METADATA_PATH,
		rateLimit((env) => env.API_RATE_LIMITER, byIp),
	);
	app.get(METADATA_PATH, async (c) => {
		if (new URL(c.req.url).origin !== new URL(c.env.API_URL).origin)
			return c.notFound();
		const { loadPoppyIssuer, poppyIssuerMetadata } =
			await import("../services/poppy-issuer");
		const context = await loadPoppyIssuer(c.env, c.req.param("organizationId"));
		if (!context) return c.notFound();
		return c.json(poppyIssuerMetadata(context));
	});
	app.use(
		AUTHORIZE_PATH,
		rateLimit((env) => env.API_RATE_LIMITER, byIp),
	);
	app.get(AUTHORIZE_PATH, async (c) => {
		const url = new URL(c.req.url);
		if (url.origin !== new URL(c.env.API_URL).origin) return c.notFound();
		if (url.search.length > 6000) return oauthError("invalid_request", 414);
		const { loadPoppyIssuer } = await import("../services/poppy-issuer");
		const context = await loadPoppyIssuer(c.env, c.req.param("organizationId"));
		if (!context?.policy.directSignIn) return c.notFound();
		const { beginPoppyDirectSignIn } =
			await import("../services/poppy-direct-sign-in");
		const result = await beginPoppyDirectSignIn(
			c.env,
			context,
			url.searchParams,
		);
		if ("error" in result) return oauthError(result.error);
		return redirectTo(result.location);
	});
	app.use(
		DEVICE_PATH,
		rateLimit((env) => env.API_RATE_LIMITER, byIp),
	);
	app.get(DEVICE_PATH, async (c) => {
		if (new URL(c.req.url).origin !== new URL(c.env.API_URL).origin)
			return c.notFound();
		const { loadPoppyIssuer } = await import("../services/poppy-issuer");
		const context = await loadPoppyIssuer(c.env, c.req.param("organizationId"));
		if (!context?.policy.directSignIn) return c.notFound();
		const { poppyDevicePage } =
			await import("../services/poppy-device-sign-in");
		return redirectTo(poppyDevicePage(c.env, context.organizationId));
	});
	// The sign-in page names the agent before anyone is signed in. The name comes
	// from the sealed request, never from the link, so a link cannot invent one.
	// authz: public — answers only for a sealed request or a live device code,
	// with the agent's public name and domain and the organization's name.
	app.post(
		REQUEST_PATH,
		rateLimit((env) => env.API_RATE_LIMITER, byIp),
		bodyLimit({
			maxSize: 16 * 1024,
			onError: () => oauthError("invalid_request", 413),
		}),
		async (c) => {
			if (new URL(c.req.url).origin !== new URL(c.env.API_URL).origin)
				return c.notFound();
			const form = new URLSearchParams(await c.req.text());
			const token = form.get("request");
			const userCode = form.get("user_code");
			if (!token && !userCode) return oauthError("invalid_request");
			const { loadPoppyIssuer } = await import("../services/poppy-issuer");
			const context = await loadPoppyIssuer(
				c.env,
				c.req.param("organizationId"),
			);
			if (!context?.policy.directSignIn) return c.notFound();
			const { openPoppyRequest } =
				await import("../services/poppy-device-sign-in");
			const { describePoppyRequest } =
				await import("../services/poppy-direct-sign-in");
			const request = await openPoppyRequest(
				c.env,
				context,
				token ? { token } : { userCode: userCode! },
			);
			if (!request) return c.notFound();
			return c.json(describePoppyRequest(context, request), 200, OAUTH_HEADERS);
		},
	);
	for (const endpoint of ["device_authorization", "token", "revoke"] as const) {
		app.post(
			`${ISSUER_PATH}/${endpoint}`,
			rateLimit((env) => env.API_RATE_LIMITER, byIp),
			bodyLimit({
				maxSize: 64 * 1024,
				onError: () => oauthError("invalid_request", 413),
			}),
			async (c) => {
				if (new URL(c.req.url).origin !== new URL(c.env.API_URL).origin)
					return c.notFound();
				if (
					c.req.header("authorization") ||
					c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !==
						"application/x-www-form-urlencoded"
				) {
					return oauthError("invalid_request");
				}
				const form = new URLSearchParams(await c.req.text());
				for (const name of [
					"grant_type",
					"code",
					"device_code",
					"client_id",
					"client_assertion",
					"client_assertion_type",
					"code_verifier",
					"redirect_uri",
					"scope",
					"refresh_token",
					"token",
					"token_type_hint",
				]) {
					if (form.getAll(name).length > 1)
						return oauthError("invalid_request");
				}
				if (form.has("client_secret")) return oauthError("invalid_client");
				const assertion = form.get("client_assertion");
				const assertionType = form.get("client_assertion_type");
				if (!assertion || !assertionType) return oauthError("invalid_client");

				const {
					loadPoppyIssuer,
					exchangePoppyCode,
					poppyIssuerLog,
					refreshPoppyTokens,
					revokePoppyToken,
				} = await import("../services/poppy-issuer");
				const { PersonalAgentAssertionFailure } =
					await import("@tedix/auth/personal-agent-assertion");
				const { PersonalAgentGrantError } =
					await import("@tedix/auth/personal-agent-issuer");
				try {
					const context = await loadPoppyIssuer(
						c.env,
						c.req.param("organizationId"),
					);
					if (!context) return c.notFound();
					if (
						endpoint === "device_authorization" &&
						!context.policy.directSignIn
					)
						return c.notFound();

					const client = {
						assertion,
						assertionType,
						clientId: form.get("client_id") ?? undefined,
					};
					if (endpoint === "device_authorization") {
						const { beginPoppyDeviceSignIn } =
							await import("../services/poppy-device-sign-in");
						const result = await beginPoppyDeviceSignIn(
							c.env,
							context,
							client,
							form,
						);
						return result.error
							? oauthError(
									result.error,
									result.error === "temporarily_unavailable" ? 503 : 400,
								)
							: c.json(result, 200, OAUTH_HEADERS);
					}
					if (endpoint === "revoke") {
						const token = form.get("token");
						if (!token) return oauthError("invalid_request");
						await revokePoppyToken(c.env, context, { ...client, token });
						return c.body(null, 200, OAUTH_HEADERS);
					}

					const grantType = form.get("grant_type");
					const resources = form.getAll("resource");
					if (grantType === POPPY_DEVICE_GRANT && context.policy.directSignIn) {
						const code = form.get("device_code");
						if (!code) return oauthError("invalid_request");
						const { exchangePoppyDeviceCode } =
							await import("../services/poppy-device-sign-in");
						const result = await exchangePoppyDeviceCode(c.env, context, {
							...client,
							code,
							resources,
						});
						return result.error
							? oauthError(result.error)
							: c.json(result.tokens, 200, OAUTH_HEADERS);
					}
					if (grantType === POPPY_REFRESH_GRANT) {
						const token = form.get("refresh_token");
						if (!token) return oauthError("invalid_request");
						const tokens = await refreshPoppyTokens(c.env, context, {
							...client,
							token,
							resources,
							scope: form.get("scope") || undefined,
						});
						return c.json(tokens, 200, OAUTH_HEADERS);
					}
					if (grantType !== POPPY_CODE_GRANT)
						return oauthError("unsupported_grant_type");
					const code = form.get("code");
					const codeVerifier = form.get("code_verifier");
					const redirectUri = form.get("redirect_uri");
					if (!code || !codeVerifier || !redirectUri)
						return oauthError("invalid_request");

					const tokens = await exchangePoppyCode(c.env, context, {
						...client,
						code,
						codeVerifier,
						redirectUri,
						resources,
					});
					return c.json(tokens, 200, OAUTH_HEADERS);
				} catch (error) {
					if (
						error instanceof PersonalAgentAssertionFailure ||
						error instanceof PersonalAgentGrantError
					) {
						poppyIssuerLog.warn("Poppy issuer refused a request", {
							event: "poppy_issuer.request_refused",
							organizationId: c.req.param("organizationId"),
							endpoint,
							code: error.code,
						});
						return oauthError(error.code);
					}
					console.error({
						event: "poppy_issuer.request_failed",
						endpoint,
						exception: safeExceptionTopology(error),
					});
					return oauthError("server_error", 500);
				}
			},
		);
	}
}

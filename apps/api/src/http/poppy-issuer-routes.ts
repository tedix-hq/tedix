import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { byIp, rateLimit } from "../middleware/rate-limit";
import {
	POPPY_CODE_GRANT,
	POPPY_ISSUER_PATH,
} from "../services/poppy-issuer-config";

const ISSUER_PATH = `${POPPY_ISSUER_PATH}/:organizationId`;
const METADATA_PATH = `/.well-known/oauth-authorization-server${ISSUER_PATH}`;
const TOKEN_PATH = `${ISSUER_PATH}/token`;

function oauthError(error: string, status = 400) {
	return Response.json(
		{ error },
		{
			status,
			headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
		},
	);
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
		return c.json(poppyIssuerMetadata(context.issuer));
	});
	app.use(
		TOKEN_PATH,
		rateLimit((env) => env.API_RATE_LIMITER, byIp),
	);
	app.post(
		TOKEN_PATH,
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
				"client_id",
				"client_assertion",
				"client_assertion_type",
				"code_verifier",
				"redirect_uri",
			]) {
				if (form.getAll(name).length > 1) return oauthError("invalid_request");
			}
			if (form.has("client_secret")) return oauthError("invalid_client");
			if (form.get("grant_type") !== POPPY_CODE_GRANT)
				return oauthError("unsupported_grant_type");
			const code = form.get("code");
			const codeVerifier = form.get("code_verifier");
			const redirectUri = form.get("redirect_uri");
			if (!code || !codeVerifier || !redirectUri)
				return oauthError("invalid_request");
			const assertion = form.get("client_assertion");
			const assertionType = form.get("client_assertion_type");
			if (!assertion || !assertionType) return oauthError("invalid_client");

			const { loadPoppyIssuer, exchangePoppyCode } =
				await import("../services/poppy-issuer");
			const { PersonalAgentAssertionFailure } =
				await import("@tedix/auth/personal-agent-assertion");
			const { PersonalAgentGrantError } =
				await import("@tedix/auth/personal-agent-issuer");
			const context = await loadPoppyIssuer(
				c.env,
				c.req.param("organizationId"),
			);
			if (!context) return c.notFound();
			try {
				const tokens = await exchangePoppyCode(c.env, context, {
					assertion,
					assertionType,
					clientId: form.get("client_id") ?? undefined,
					code,
					codeVerifier,
					redirectUri,
					resources: form.getAll("resource"),
				});
				return c.json(tokens, 200, {
					"Cache-Control": "no-store",
					Pragma: "no-cache",
				});
			} catch (error) {
				if (
					error instanceof PersonalAgentAssertionFailure ||
					error instanceof PersonalAgentGrantError
				) {
					return oauthError(error.code);
				}
				throw error;
			}
		},
	);
}

import type { Hono } from "hono";
import { getApiDiscoveryUrls, renderApiReferenceHtml } from "../api-discovery";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { createContext } from "../rpc/orpc";
import { byIp, rateLimit } from "../middleware/rate-limit";

// The public contract changes only with a new Worker version. Share generation
// across concurrent requests, caching JSON rather than a consumable Response.
let publicSpec: Promise<string> | undefined;
async function renderPublicSpec(apiUrl: string) {
	const [{ ROUTERS }, { generatePublicOpenApiDocument }] = await Promise.all([
		import("@tedix/api-contract/utils/contract-routers"),
		import("../openapi-document"),
	]);
	return JSON.stringify(await generatePublicOpenApiDocument(ROUTERS, apiUrl));
}

export function registerOpenApiDocs(app: Hono<{ Bindings: CloudflareEnv }>) {
	// authz: public — API metadata landing response; contains no tenant or principal data.
	app.get("/", (c) => {
		const urls = getApiDiscoveryUrls(c.env.API_URL);
		return c.json({
			name: "Tedix API",
			openapi: urls.openapi,
			documentation: urls.documentation,
		});
	});

	// authz: public — machine-readable public API contract and security scheme metadata.
	app.get("/openapi.json", async (c) => {
		try {
			publicSpec ??= renderPublicSpec(c.env.API_URL).catch((error) => {
				publicSpec = undefined;
				throw error;
			});
			return c.body(await publicSpec, 200, {
				"Content-Type": "application/json",
			});
		} catch (err) {
			console.error(
				JSON.stringify({
					event: "api.openapi_spec_generation_failed",
					exception: safeExceptionTopology(err),
				}),
			);
			return c.json({ error: "Internal server error" }, 500);
		}
	});

	/**
	 * API documentation endpoint (Scalar UI)
	 * Provides interactive API reference powered by Scalar
	 */
	// authz: public — interactive renderer for the same public OpenAPI contract.
	app.get("/docs", (c) => {
		const faviconHref = (() => {
			try {
				const url = new URL(c.env.API_URL);
				const hostParts = url.hostname.split(".");
				if (hostParts.length > 2) {
					const rootDomain = hostParts.slice(-2).join(".");
					return `${url.protocol}//${rootDomain}/favicon.ico`;
				}
				return `${url.protocol}//${url.hostname}/favicon.ico`;
			} catch {
				return "https://tedix.dev/favicon.ico";
			}
		})();

		const html = renderApiReferenceHtml({
			apiUrl: c.env.API_URL,
			faviconHref,
		});

		return c.html(html);
	});

	app.use(
		"/auth/oidc/*",
		rateLimit((env) => env.API_RATE_LIMITER, byIp, { limit: 100 }),
	);

	// authz: public — OIDC protocol routes validate state, provider signatures and active membership.
	app.all("/auth/oidc/:verb", async (c) => {
		const { handleOidcLogin } = await import("../oidc-login");
		return handleOidcLogin(c.req.raw, createContext(c.req.raw, c.env));
	});

	// Health check. Mirrors the eager handler in ../index.ts, including deployedSha —
	// the two must not disagree about which release is live.
	// authz: public — liveness and deployed-sha provenance only; no tenant state.
	app.get("/health", (c) =>
		c.json({
			status: "ok",
			service: "api",
			deployedSha: String(c.env.GIT_SHA || "unknown"),
			timestamp: new Date().toISOString(),
		}),
	);

	// authz: public — only the bound workspace worker's liveness and release.
	app.get("/health/workspace-do", async (c) => {
		const response = await c.env.WORKSPACE_RUNTIME.fetch(
			"https://workspace-do/health",
		);
		if (!response.ok)
			return c.json({ status: "error", service: "workspace-do" }, 502);
		return response;
	});

	// authz: public OAuth authorization servers must reach this callback; the
	// authenticated, encrypted state binds tenant, operator, issuer, PKCE verifier,
	// resource, and expiry before any authorization code is redeemed.
	app.get("/oauth/mcp/callback", async (c) => {
		const { handleOutboundMcpOAuthCallback } =
			await import("../oauth-cimd-callback");
		return handleOutboundMcpOAuthCallback(c.req.raw, c.env);
	});

	/**
	 * Read back the exact skill-runtime version visible through API's service
	 * binding. The deploy lane compares this response with the runtime's direct
	 * health endpoint so a stale binding cannot silently admit workflows.
	 */
	// authz: public — deployment binding provenance only; no runtime or tenant state.
	app.get("/health/skill-runtime", async (c) => {
		try {
			const response = await c.env.SKILL_RUNTIME.fetch(
				"https://skill-runtime/health",
			);
			const skillRuntime = await response.json();
			if (!response.ok) {
				return c.json(
					{
						status: "error",
						service: "api-skill-runtime-binding",
						upstreamStatus: response.status,
						skillRuntime,
					},
					502,
				);
			}

			return c.json({
				status: "ok",
				service: "api-skill-runtime-binding",
				apiVersion: {
					id: c.env.CF_VERSION_METADATA.id,
					tag: c.env.CF_VERSION_METADATA.tag,
					timestamp: c.env.CF_VERSION_METADATA.timestamp,
				},
				skillRuntime,
			});
		} catch (error) {
			console.error(
				JSON.stringify({
					event: "api.skill_runtime_binding_health_failed",
					exception: safeExceptionTopology(error),
				}),
			);
			return c.json(
				{
					status: "error",
					service: "api-skill-runtime-binding",
					error: "skill_runtime_binding_unavailable",
				},
				502,
			);
		}
	});
}

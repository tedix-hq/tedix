import { mcpPlatformHosts } from "./platform-hosts";
import { getApiClient } from "./lib/api-client";
import { contentFreeMcpException, createMcpLogger } from "./log";
import {
	recordMcpAccessDenial,
	recordProtocolDenialIfPresent,
} from "./mcp/security-decision";
import type { HostnameRouteInput } from "./hostname-route-input";
import { enforceHostnameRateLimit } from "./hostname-rate-limit";
import { resolveAppBySlug } from "./resolution";
import type { ResolvedApp } from "./resolution-types";
import {
	isRetryableUpstreamError,
	unexpectedGatewayErrorResponse,
	upstreamUnavailableResponse,
} from "./upstream";
import { validateMcpOrigin } from "./mcp-origin";
import { enforceMcpAccess } from "./mcp-access";
import { handleMcpRequest } from "./mcp-request";
import { honoApp } from "./public-routes";

const log = createMcpLogger("mcp.router");

export async function routeBaseDomain({
	auth,
	url,
	hostname,
	clientIp,
	isDev,
	env,
	ctx,
	phaseTimings,
}: Omit<HostnameRouteInput, "traffic">): Promise<Response> {
	const { request, oauthJwtPayload, multiOrgSelection } = auth;
	const isMcpRoute =
		url.pathname === "/mcp" || url.pathname.startsWith("/mcp/");

	if (!isMcpRoute) {
		return honoApp.fetch(request, env, ctx);
	}

	let domainApp: Awaited<
		ReturnType<ReturnType<typeof getApiClient>["apps"]["getByDomain"]>
	>["app"] = null;
	try {
		const client = getApiClient({
			serviceFetch: env.API_SERVICE,
		});
		domainApp = (
			await client.apps.getByDomain({
				domain: hostname,
			})
		).app;
	} catch (error) {
		log.error("Custom domain lookup failed", {
			event: "router.custom_domain_lookup_failed",
			serverHost: hostname,
			outcome: "unavailable",
			error,
		});
		// A transient apps/api drop here would otherwise silently fall through
		// to the dev fallback; surface it honestly as 503 + Retry-After.
		if (isRetryableUpstreamError(error)) {
			return upstreamUnavailableResponse();
		}
	}

	if (domainApp) {
		if (isDev) {
			console.log(
				`[MCP Router] Base domain ${hostname} is registered as customMcpDomain for app: ${domainApp.slug}`,
			);
		}

		let resolvedApp: ResolvedApp | null;
		try {
			resolvedApp = await resolveAppBySlug(domainApp.slug, env, ctx);
		} catch (error) {
			log.error("Custom domain app metadata load failed", {
				event: "router.custom_domain_metadata_failed",
				serverHost: hostname,
				appSlug: domainApp.slug,
				outcome: "unavailable",
				error,
			});
			if (isRetryableUpstreamError(error)) {
				return upstreamUnavailableResponse();
			}
			return new Response(
				JSON.stringify({
					error: "Upstream error",
					message: "Failed to resolve custom MCP domain app metadata.",
				}),
				{ status: 502, headers: { "Content-Type": "application/json" } },
			);
		}
		if (!resolvedApp || resolvedApp.app.id !== domainApp.id) {
			log.error("Custom domain app metadata missing", {
				event: "router.custom_domain_metadata_missing",
				serverHost: hostname,
				appSlug: domainApp.slug,
				outcome: "misconfigured",
			});
			return new Response(
				JSON.stringify({
					error: "Upstream error",
					message: "Failed to resolve custom MCP domain app metadata.",
				}),
				{ status: 502, headers: { "Content-Type": "application/json" } },
			);
		}
		const rateLimitError = await enforceHostnameRateLimit({
			request,
			resolvedApp,
			env,
			ctx,
			clientIp,
		});
		if (rateLimitError) return rateLimitError;

		const accessError = await phaseTimings.measure("policy", () =>
			enforceMcpAccess({
				request,
				hostname,
				resolvedApp,
				env,
				oauthJwtPayload,
				multiOrgSelection,
				isDev,
			}),
		);
		if (accessError) {
			if (accessError.reason)
				await recordMcpAccessDenial({
					request,
					resolvedApp,
					env,
					ctx,
					reason: accessError.reason,
					httpStatus: accessError.response.status,
				});
			return accessError.response;
		}

		const originError = validateMcpOrigin(request, env, resolvedApp);
		if (originError) {
			await recordMcpAccessDenial({
				request,
				resolvedApp,
				env,
				ctx,
				reason: originError.reason,
				httpStatus: originError.response.status,
			});
			return originError.response;
		}
		let response: Response;
		try {
			response = await handleMcpRequest(
				request,
				resolvedApp,
				env,
				ctx,
				multiOrgSelection,
			);
		} catch (error) {
			const retryable = isRetryableUpstreamError(error);
			const fields = {
				event: "router.custom_domain_request_failed",
				serverHost: hostname,
				outcome: "unavailable",
				error: contentFreeMcpException(error),
			} as const;
			if (retryable) log.warn("MCP request upstream unavailable", fields);
			else log.error("MCP request failed", fields);
			return retryable
				? upstreamUnavailableResponse()
				: unexpectedGatewayErrorResponse();
		}
		return recordProtocolDenialIfPresent({
			request,
			response,
			resolvedApp,
			env,
			ctx,
		});
	}

	// Local dev fallback
	const defaultAppSlug = env.DEFAULT_APP_SLUG;

	if (defaultAppSlug) {
		if (isDev) {
			console.log(
				`[MCP Router] Base domain with DEFAULT_APP_SLUG fallback: ${defaultAppSlug}`,
			);
		}

		try {
			const result = await resolveAppBySlug(defaultAppSlug, env, ctx);

			if (result) {
				if (isDev) {
					console.log(
						`[MCP Router] >>> Stateless MCP for default app: ${result.app.slug} (${result.app.id})`,
					);
				}

				const resolvedApp: ResolvedApp = {
					app: {
						id: result.app.id,
						slug: result.app.slug,
						name: result.app.name,
						domain: result.app.domain,
						organizationId: result.app.organizationId,
						visibility: result.app.visibility,
					},
					metadata: result.metadata,
					tools: result.tools ?? [],
				};

				const rateLimitError = await enforceHostnameRateLimit({
					request,
					resolvedApp,
					env,
					ctx,
					clientIp,
				});
				if (rateLimitError) return rateLimitError;

				const accessError = await phaseTimings.measure("policy", () =>
					enforceMcpAccess({
						request,
						hostname,
						resolvedApp,
						env,
						oauthJwtPayload,
						multiOrgSelection,
						isDev,
					}),
				);
				if (accessError) {
					if (accessError.reason)
						await recordMcpAccessDenial({
							request,
							resolvedApp,
							env,
							ctx,
							reason: accessError.reason,
							httpStatus: accessError.response.status,
						});
					return accessError.response;
				}

				const originError = validateMcpOrigin(request, env, resolvedApp);
				if (originError) {
					await recordMcpAccessDenial({
						request,
						resolvedApp,
						env,
						ctx,
						reason: originError.reason,
						httpStatus: originError.response.status,
					});
					return originError.response;
				}
				return recordProtocolDenialIfPresent({
					request,
					response: await handleMcpRequest(
						request,
						resolvedApp,
						env,
						ctx,
						multiOrgSelection,
					),
					resolvedApp,
					env,
					ctx,
				});
			}
		} catch (error) {
			log.error("Default app lookup failed", {
				event: "router.default_app_lookup_failed",
				appSlug: defaultAppSlug,
				outcome: "unavailable",
				error,
			});
			if (isRetryableUpstreamError(error)) {
				return upstreamUnavailableResponse();
			}
		}
		if (isDev) {
			console.log(
				`[MCP Router] DEFAULT_APP_SLUG '${defaultAppSlug}' not found in database`,
			);
		}
	}

	if (isDev) {
		console.log(
			`[MCP Router] Base domain access rejected - subdomain required`,
		);
	}

	return new Response(
		JSON.stringify({
			error: "App subdomain required",
			message: `All MCP access requires an app subdomain. Use {app}.${mcpPlatformHosts(env).mcpHostSuffix} format.`,
			example: `tedix.${mcpPlatformHosts(env).mcpHostSuffix}/mcp`,
			hint: "For local development, set DEFAULT_APP_SLUG=tedix in wrangler.jsonc vars or use X-Tedix-Host header",
		}),
		{
			status: 400,
			headers: { "Content-Type": "application/json" },
		},
	);
}

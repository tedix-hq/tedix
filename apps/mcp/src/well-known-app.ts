import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import { extractAppFromHostname, type HostnameInfo } from "./hostname";
import { getApiClient } from "./lib/api-client";
import { createMcpLogger } from "./log";
import { resolveAppBySlug } from "./resolution";
import type { AppData, ResolvedApp } from "./resolution-types";
import { isRetryableUpstreamError } from "./upstream";

const log = createMcpLogger("mcp.well_known");

/**
 * Look up app by hostname using API client
 */
export async function lookupAppByHostname(
	hostnameInfo: HostnameInfo,
	hostname: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
	app: AppData | null;
	challengeToken: string | null;
	resolved?: ResolvedApp | null;
	/** True when the lookup failed because apps/api was transiently unavailable
	 * (vs. a genuine not-found). Lets callers return 503 instead of 404. */
	upstreamUnavailable?: boolean;
}> {
	const client = getApiClient({
		serviceFetch: env.API_SERVICE,
		headers: { "X-Tedix-Tedi-Scopes": "apps:read" },
	});

	try {
		if (hostnameInfo.type === "base_domain") {
			const domainResult = await client.apps.getByDomain({ domain: hostname });
			if (domainResult.app) {
				return {
					app: {
						id: domainResult.app.id,
						name: domainResult.app.name,
						slug: domainResult.app.slug,
						domain: domainResult.app.domain,
						organizationId: domainResult.app.organizationId,
						visibility: domainResult.app.visibility,
					},
					challengeToken: null,
				};
			}
		}

		const slug =
			hostnameInfo.type === "base_domain"
				? env.DEFAULT_APP_SLUG
				: hostnameInfo.type === "subdomain"
					? hostnameInfo.appSlug
					: undefined;
		if (slug) {
			const resolved = await resolveAppBySlug(slug, env, ctx);
			return {
				app: resolved?.app ?? null,
				challengeToken: resolved?.app.openaiChallengeToken ?? null,
				resolved,
			};
		}

		if (hostnameInfo.type === "custom" && hostnameInfo.customDomain) {
			const domainResult = await client.apps.getByDomain({
				domain: hostnameInfo.customDomain,
			});
			if (domainResult.app) {
				const slugResult = await resolveAppBySlug(
					domainResult.app.slug,
					env,
					ctx,
				);
				if (slugResult && slugResult.app.id !== domainResult.app.id) {
					return { app: null, challengeToken: null };
				}
				return {
					app: {
						id: domainResult.app.id,
						name: domainResult.app.name,
						slug: domainResult.app.slug,
						domain: domainResult.app.domain,
						organizationId: domainResult.app.organizationId,
						visibility: domainResult.app.visibility,
						logoUrl: slugResult?.app.logoUrl ?? null,
						openaiChallengeToken: slugResult?.app.openaiChallengeToken,
					},
					challengeToken: slugResult?.app.openaiChallengeToken ?? null,
					resolved: slugResult,
				};
			}
		}
	} catch (error) {
		log.error("Failed to look up app", {
			event: "well_known.app_lookup_failed",
			error,
			outcome: "unavailable",
		});
		// A transient apps/api outage must not masquerade as a genuine
		// not-found — surface it so the handler can return 503, not 404.
		return {
			app: null,
			challengeToken: null,
			upstreamUnavailable: isRetryableUpstreamError(error),
		};
	}

	return { app: null, challengeToken: null };
}

/**
 * Resolve the app and its mcpConfig for a given hostname.
 */
export async function resolveAppMcpConfig(
	hostname: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{
	hostnameInfo: HostnameInfo;
	app: AppData | null;
	mcpConfig: AppMetadata["mcpConfig"] | undefined;
	tools: AppTool[];
	/** The full app record's description; the hostname lookup omits it. */
	description?: string | null;
	upstreamUnavailable?: boolean;
}> {
	const hostnameInfo = extractAppFromHostname(hostname, env);
	const lookup = await lookupAppByHostname(hostnameInfo, hostname, env, ctx);
	const { app } = lookup;

	let tools: AppTool[] = [];
	let description: string | null | undefined;
	let mcpConfigUpstreamUnavailable = false;
	const mcpConfig = app
		? await (async () => {
				try {
					const result =
						lookup.resolved === undefined
							? await resolveAppBySlug(app.slug, env, ctx)
							: lookup.resolved;
					if (result?.app.id !== app.id) return undefined;
					tools = result?.tools ?? [];
					description = result?.app.description;
					return result?.metadata?.mcpConfig;
				} catch (error) {
					// App resolved but its mcpConfig fetch failed transiently — flag
					// so callers can return 503 rather than a misleading 404.
					mcpConfigUpstreamUnavailable = isRetryableUpstreamError(error);
					return undefined;
				}
			})()
		: undefined;

	return {
		hostnameInfo,
		app,
		mcpConfig,
		tools,
		description,
		upstreamUnavailable:
			lookup.upstreamUnavailable || mcpConfigUpstreamUnavailable,
	};
}

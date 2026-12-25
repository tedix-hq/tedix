import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import type { HostnameInfo } from "./hostname";
import { getApiClient } from "./lib/api-client";
import {
	peekCachedAppForAttribution,
	resolveCachedApp,
} from "./resolution-cache";
import type { ResolvedApp } from "./resolution-types";
import { withUpstreamRetry } from "./upstream";

export function resolveAppBySlug(
	slug: string,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ResolvedApp | null> {
	return resolveAppFromHostname({ type: "subdomain", appSlug: slug }, env, ctx);
}

/**
 * The app this isolate last resolved for a host, without any I/O. It may be
 * past its TTL or epoch, so use it only to attribute an edge denial, never to
 * serve a request.
 */
export function peekResolvedAppForAttribution(
	hostnameInfo: HostnameInfo,
): ResolvedApp | null {
	if (hostnameInfo.type === "base_domain") return null;
	return peekCachedAppForAttribution(resolutionCacheKey(hostnameInfo));
}

function resolutionCacheKey(hostnameInfo: HostnameInfo): string {
	return hostnameInfo.type === "subdomain"
		? `mcp-subdomain:${hostnameInfo.appSlug ?? "unknown"}`
		: `custom:${hostnameInfo.customDomain ?? "unknown"}`;
}

export async function resolveAppFromHostname(
	hostnameInfo: HostnameInfo,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ResolvedApp | null> {
	if (hostnameInfo.type === "base_domain") {
		return null;
	}

	const snapshot = await resolveHostnameSnapshot(hostnameInfo, env, ctx);
	if (hostnameInfo.type !== "custom" || !snapshot) return snapshot;

	// Cache the domain binding under its own epoch. Every hostname for the app
	// uses the slug snapshot for the full app and tool list.
	const resolved = await resolveAppBySlug(snapshot.app.slug, env, ctx);
	if (!resolved) return snapshot;
	if (resolved.app.id !== snapshot.app.id) return null;
	return resolved.app.domain === null
		? { ...resolved, app: { ...resolved.app, domain: snapshot.app.domain } }
		: resolved;
}

async function resolveHostnameSnapshot(
	hostnameInfo: HostnameInfo,
	env: CloudflareEnv,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<ResolvedApp | null> {
	const cacheKey = resolutionCacheKey(hostnameInfo);
	return resolveCachedApp(cacheKey, env, ctx, (options = {}) => {
		const { signal, ...retry } = options;
		const client = getApiClient({
			serviceFetch: env.API_SERVICE,
			headers: { "X-Tedix-Tedi-Scopes": "apps:read" },
		});
		return withUpstreamRetry(
			async () => {
				if (hostnameInfo.type === "subdomain" && hostnameInfo.appSlug) {
					const result = await client.apps.getBySlugWithTools(
						{ slug: hostnameInfo.appSlug },
						{ signal },
					);
					if (!result.app) return null;
					const metadata = result.app.metadata as AppMetadata | null;
					return {
						tools: result.tools ?? [],
						app: {
							id: result.app.id,
							name: result.app.name,
							slug: result.app.slug,
							domain: result.app.primaryDomain,
							organizationId: result.app.organizationId,
							description: result.app.description,
							logoUrl: result.app.logoUrl,
							customMcpDomain: result.app.customMcpDomain,
							openaiChallengeToken: result.app.openaiChallengeToken,
							openaiAppId: result.app.openaiAppId,
							appStoreStatus: result.app.appStoreStatus,
							visibility: result.app.visibility,
							discoveryStatus: result.app.discoveryStatus,
							cmsSite: result.cmsSite ?? null,
							organizationSlug: result.organizationSlug ?? null,
							metadata,
						},
						metadata: metadata ?? null,
						catalogMcp: result.catalogMcp ?? null,
						catalogResources: result.catalogResources ?? [],
						catalogResourceTemplates: result.catalogResourceTemplates ?? [],
						catalogPrompts: result.catalogPrompts ?? [],
					};
				}
				if (hostnameInfo.type === "custom" && hostnameInfo.customDomain) {
					const domainResult = await client.apps.getByDomain(
						{ domain: hostnameInfo.customDomain },
						{ signal },
					);
					if (!domainResult.app) return null;

					return {
						app: domainResult.app,
						metadata: null,
						tools: [],
					};
				}
				return null;
			},
			{ operation: "resolve_app", resource: cacheKey, ...retry },
		);
	});
}

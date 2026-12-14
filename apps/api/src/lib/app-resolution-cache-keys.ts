export type AppResolutionIdentity = {
	slug: string;
	primaryDomain?: string | null;
	customMcpDomain?: string | null;
};

/** The routing cache keys apps/mcp resolves these apps by. */
export function appResolutionCacheKeys(
	apps: readonly AppResolutionIdentity[],
): string[] {
	const keys = new Set<string>();
	for (const app of apps) {
		if (app.slug) keys.add(`mcp-subdomain:${app.slug}`);
		for (const domain of [app.primaryDomain, app.customMcpDomain]) {
			if (domain) keys.add(`custom:${domain}`);
		}
	}
	return [...keys];
}

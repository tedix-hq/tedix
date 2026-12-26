/**
 * The organization's unified gateway: an authenticated Code Mode app,
 * preferring the `-unified` one. Per-tool proxy apps can also be authenticated
 * and aggregate an app, but they have no Code Mode. A new organization's
 * gateway aggregates no apps yet; it is still the gateway.
 */
export function pickUnifiedGateway<
	T extends { slug: string; metadata: unknown },
>(apps: readonly T[]): T | null {
	const candidates = apps.filter((app) => {
		const config = (
			app.metadata as { mcpConfig?: Record<string, unknown> } | null
		)?.mcpConfig;
		if (config?.authMode !== "authenticated" || config.codeMode !== true)
			return false;
		const holds = (list: unknown) => Array.isArray(list) && list.length > 0;
		return (
			holds(config.aggregateApps) ||
			holds(config.aggregateTedis) ||
			app.slug.endsWith("-unified")
		);
	});
	return (
		candidates.find((app) => app.slug.endsWith("-unified")) ??
		candidates[0] ??
		null
	);
}

export function sanitizeNamespace(value: string): string {
	const namespace = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return /^[a-z]/.test(namespace) ? namespace : `app_${namespace || "catalog"}`;
}

export function hasAggregateAppOverlay(app: { metadata?: unknown }): boolean {
	const metadata =
		typeof app.metadata === "object" && app.metadata !== null
			? (app.metadata as Record<string, unknown>)
			: {};
	const mcpConfig =
		typeof metadata.mcpConfig === "object" && metadata.mcpConfig !== null
			? (metadata.mcpConfig as Record<string, unknown>)
			: {};
	return (
		Array.isArray(mcpConfig.aggregateApps) && mcpConfig.aggregateApps.length > 0
	);
}

export type AggregateAppEntry = {
	slug: string;
	/** Stable id of the linked app; entries match by it, never by slug. */
	appId: string;
	prefix?: string;
	toolIds?: string[];
	endpointPrefixes?: string[];
	connectionLabel?: string;
	connectionProviderId?: string;
	connectionScope?: "tenant" | "user" | "hybrid";
	connectionScopes?: string[];
};

export function readAggregateApps(
	mcpConfig: Record<string, unknown>,
): AggregateAppEntry[] {
	return Array.isArray(mcpConfig.aggregateApps)
		? mcpConfig.aggregateApps
				.filter(
					(entry): entry is AggregateAppEntry =>
						Boolean(entry) &&
						typeof entry === "object" &&
						typeof (
							entry as {
								slug?: unknown;
							}
						).slug === "string",
				)
				.map((entry) => ({
					...entry,
				}))
		: [];
}

/**
 * Insert `nextEntry` or merge it into the entry that already links to the same
 * app, matched by `appId`. Later duplicates of the same link are dropped.
 */
export function upsertAggregateAppEntry(
	entries: AggregateAppEntry[],
	nextEntry: AggregateAppEntry,
): {
	entries: AggregateAppEntry[];
	attached: boolean;
} {
	let attached = true;
	const merged: AggregateAppEntry[] = [];
	for (const entry of entries) {
		if (entry.appId !== nextEntry.appId) {
			merged.push(entry);
			continue;
		}
		if (!attached) continue;
		attached = false;
		merged.push({
			...entry,
			...nextEntry,
		});
	}
	if (attached) merged.push(nextEntry);
	return {
		entries: merged,
		attached,
	};
}

/**
 * Split `entries` into the first entry matching the detach request and the
 * entries that remain. `appId` identifies the linked app; `prefix` narrows by
 * Code Mode namespace. At least one criterion must be given.
 */
export function detachAggregateAppEntries(
	entries: AggregateAppEntry[],
	target: { appId?: string | null; prefix?: string },
): {
	aggregateEntry: AggregateAppEntry | null;
	remainingAggregateApps: AggregateAppEntry[];
} {
	const matches = (entry: AggregateAppEntry) => {
		if (target.appId && entry.appId !== target.appId) return false;
		if (target.prefix) {
			const entryNamespace = entry.prefix ?? sanitizeNamespace(entry.slug);
			if (entryNamespace !== target.prefix) return false;
		}
		return Boolean(target.appId || target.prefix);
	};
	const aggregateEntry = entries.find(matches) ?? null;
	return {
		aggregateEntry,
		remainingAggregateApps: aggregateEntry
			? entries.filter((entry) => !matches(entry))
			: entries,
	};
}

export function readNamespaceToolScopes(
	mcpConfig: Record<string, unknown>,
): Record<string, string[]> {
	return mcpConfig.toolScopes &&
		typeof mcpConfig.toolScopes === "object" &&
		!Array.isArray(mcpConfig.toolScopes)
		? Object.fromEntries(
				Object.entries(mcpConfig.toolScopes).filter(
					(entry): entry is [string, string[]] =>
						Array.isArray(entry[1]) &&
						entry[1].every((scope) => typeof scope === "string"),
				),
			)
		: {};
}

export function mergeNamespaceToolScopes(
	mcpConfig: Record<string, unknown>,
	namespace: string,
	scopes: string[],
): Record<string, string[]> {
	const current = readNamespaceToolScopes(mcpConfig);
	current[namespace] = [...new Set(scopes)];
	return current;
}

export function removeNamespaceToolScopes(
	mcpConfig: Record<string, unknown>,
	namespaces: string[],
): {
	toolScopes: Record<string, string[]>;
	removedKeys: string[];
} {
	const namespaceSet = new Set(namespaces.filter(Boolean));
	const current = readNamespaceToolScopes(mcpConfig);
	const removedKeys = Object.keys(current).filter((key) =>
		namespaceSet.has(key),
	);
	for (const key of removedKeys) delete current[key];
	return {
		toolScopes: current,
		removedKeys,
	};
}

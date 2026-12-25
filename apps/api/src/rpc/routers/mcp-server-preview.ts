import { type ToolScopeHints } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import type { DbClient } from "@tedix/db/client";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAggregateAllowedSourceOrganizationIds } from "@tedix/db/queries/app-aggregate-sources";
import {
	listPreviewSourceAppsByIds,
	listPreviewSourceAppsBySlugs,
	type PreviewSourceAppRow,
} from "@tedix/db/queries/apps";
import {
	listToolsForScopePreviewByAppIds,
	type ToolScopePreviewResult,
} from "@tedix/db/queries/tools/app-tools";
import type { App, McpConfig } from "@tedix/db/schema/apps";

type AggregateEntry = {
	slug: string;
	/** Stable app id; preferred over slug when present. */
	appId?: string;
	prefix?: string;
	connectionLabel?: string;
};

export type PreviewTool = {
	toolId: string;
	title?: string;
	toolTypeId?: string | null;
	config?: Record<string, unknown> | null;
	annotations?: ToolScopeHints | null;
	// The rest of the auth shape the scope resolver reads. Without these a
	// destructive, private, or auth-required tool previews at its (much weaker)
	// namespace fallback instead of the scope the edge enforces.
	writeCapability?: string | null;
	authRequired?: boolean | null;
	visibility?: string | null;
	sourceSlug: string;
	sourceAppId: string;
	prefix: string | null;
};

type PreviewSource = {
	slug: string;
	appId: string;
	prefix: string | null;
	toolCount: number;
};

type SkippedPreviewSource = {
	slug: string;
	reason: string;
	upstreamMcpUrl?: string | null;
};

type PreviewApp = Pick<App, "id" | "slug" | "organizationId" | "metadata">;

type PreviewGraph = {
	/** Keyed by {@link previewRef}: `id:<appId>` or a lowercased slug. */
	appsByRef: Map<string, PreviewApp>;
	unavailable: Map<string, string>;
	toolsByAppId: Map<string, ToolScopePreviewResult[]>;
};

function previewSlug(slug: string): string {
	return slug.toLowerCase();
}

function getAggregateApps(
	mcpConfig: McpConfig | null | undefined,
): AggregateEntry[] {
	const entries = mcpConfig?.aggregateApps;
	if (!Array.isArray(entries)) return [];
	return entries.filter(
		(entry): entry is AggregateEntry =>
			!!entry &&
			typeof entry === "object" &&
			typeof (entry as AggregateEntry).slug === "string" &&
			(entry as AggregateEntry).slug.length > 0,
	);
}

function prefixToolId(prefix: string, toolId: string): string {
	return `${prefix}__${toolId}`;
}

/**
 * Graph key for one aggregate entry. An entry with a stable `appId` is linked
 * by id; only entries written before ids were stored fall back to the slug.
 */
function previewRef(entry: Pick<AggregateEntry, "slug" | "appId">): string {
	return typeof entry.appId === "string" && entry.appId
		? `id:${entry.appId}`
		: previewSlug(entry.slug);
}

/** Hydrate each aggregate depth in bulk; recurse only after ownership checks. */
export async function loadPreviewGraph(
	db: DbClient,
	root: App,
): Promise<PreviewGraph> {
	const appsByRef = new Map<string, PreviewApp>([
		[previewSlug(root.slug), root],
		[`id:${root.id}`, root],
	]);
	const unavailable = new Map<string, string>();
	const pending = new Set(
		getAggregateApps(getAppMetadataJson(root)?.mcpConfig).map(previewRef),
	);

	while (pending.size > 0) {
		const refs = [...pending].filter(
			(ref) => !appsByRef.has(ref) && !unavailable.has(ref),
		);
		pending.clear();
		if (refs.length === 0) break;
		const slugs = refs.filter((ref) => !ref.startsWith("id:"));
		const ids = refs
			.filter((ref) => ref.startsWith("id:"))
			.map((ref) => ref.slice(3));
		const candidatesByRef = new Map<string, PreviewSourceAppRow[]>();
		const addCandidate = (ref: string, row: PreviewSourceAppRow) => {
			const candidates = candidatesByRef.get(ref) ?? [];
			candidates.push(row);
			candidatesByRef.set(ref, candidates);
		};
		if (slugs.length > 0) {
			for (const row of await listPreviewSourceAppsBySlugs(db, slugs)) {
				addCandidate(previewSlug(row.slug), row);
			}
		}
		if (ids.length > 0) {
			for (const row of await listPreviewSourceAppsByIds(db, ids)) {
				addCandidate(`id:${row.id}`, row);
			}
		}
		const allowedOrganizations = await getAggregateAllowedSourceOrganizationIds(
			db,
			root.organizationId,
			[...candidatesByRef.values()].flatMap((rows) =>
				rows.map((row) => row.organizationId),
			),
		);
		for (const ref of refs) {
			const candidates = candidatesByRef.get(ref) ?? [];
			// Slugs can repeat across organizations. Prefer the caller's own app;
			// never select an unrelated tenant merely because its row came first.
			// An id names exactly one row, which must pass the same boundary.
			const source =
				candidates.find((row) => row.organizationId === root.organizationId) ??
				candidates.find((row) => allowedOrganizations.has(row.organizationId));
			if (!source) {
				unavailable.set(
					ref,
					candidates.length > 0
						? "aggregate app is outside the allowed preview boundary"
						: "aggregate app not found",
				);
				continue;
			}
			appsByRef.set(ref, source);
			for (const entry of getAggregateApps(
				getAppMetadataJson(source)?.mcpConfig,
			)) {
				pending.add(previewRef(entry));
			}
		}
	}

	const toolsByAppId = new Map<string, ToolScopePreviewResult[]>();
	for (const tool of await listToolsForScopePreviewByAppIds(db, [
		...new Set([...appsByRef.values()].map((app) => app.id)),
	])) {
		const tools = toolsByAppId.get(tool.appId) ?? [];
		tools.push(tool);
		toolsByAppId.set(tool.appId, tools);
	}
	return { appsByRef, unavailable, toolsByAppId };
}

export function collectPreviewToolsForApp(
	app: PreviewApp,
	graph: PreviewGraph,
	options?: {
		prefix?: string | null;
		visited?: Set<string>;
	},
): {
	tools: PreviewTool[];
	sources: PreviewSource[];
	skippedSources: SkippedPreviewSource[];
} {
	const metadata = getAppMetadataJson(app);
	const mcpConfig = metadata?.mcpConfig;
	const prefix = options?.prefix ?? null;
	const visited = options?.visited ?? new Set<string>();

	if (visited.has(app.slug)) {
		return {
			tools: [],
			sources: [],
			skippedSources: [{ slug: app.slug, reason: "cycle detected" }],
		};
	}
	visited.add(app.slug);

	const dbTools = (graph.toolsByAppId.get(app.id) ?? []).filter(
		(tool) => tool.enabled !== false,
	);
	const ownTools = dbTools.map((tool): PreviewTool => ({
		title: tool.title,
		toolId: prefix ? prefixToolId(prefix, tool.toolId) : tool.toolId,
		toolTypeId: tool.toolTypeId,
		config: prefix
			? { ...tool.config, _aggregateNamespace: prefix }
			: tool.config,
		annotations: tool.annotations as ToolScopeHints | null,
		writeCapability: tool.writeCapability,
		authRequired: tool.authRequired,
		visibility: tool.visibility,
		sourceSlug: app.slug,
		sourceAppId: app.id,
		prefix,
	}));

	const sources: PreviewSource[] =
		ownTools.length > 0
			? [{ slug: app.slug, appId: app.id, prefix, toolCount: ownTools.length }]
			: [];
	const skippedSources: SkippedPreviewSource[] = [];
	const tools = [...ownTools];

	const upstreamMcpUrl =
		typeof mcpConfig?.upstreamMcpUrl === "string"
			? mcpConfig.upstreamMcpUrl
			: null;
	if (upstreamMcpUrl) {
		skippedSources.push({
			slug: app.slug,
			reason:
				"stale upstreamMcpUrl ignored; materialize upstream tools into D1 app_tools before scope preview",
			upstreamMcpUrl,
		});
	}

	for (const entry of getAggregateApps(mcpConfig)) {
		const sourceApp = graph.appsByRef.get(previewRef(entry));
		if (!sourceApp) {
			skippedSources.push({
				slug: entry.slug,
				reason:
					graph.unavailable.get(previewRef(entry)) ?? "aggregate app not found",
			});
			continue;
		}
		const entryPrefix = prefix ?? entry.prefix ?? entry.slug;
		const nested = collectPreviewToolsForApp(sourceApp, graph, {
			prefix: entryPrefix,
			visited: new Set(visited),
		});
		tools.push(...nested.tools);
		sources.push(...nested.sources);
		skippedSources.push(...nested.skippedSources);
	}

	return { tools, sources, skippedSources };
}

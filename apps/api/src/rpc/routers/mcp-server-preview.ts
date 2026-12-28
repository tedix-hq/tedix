import { type ToolScopeHints } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import type { DbClient } from "@tedix/db/client";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAggregateAllowedSourceOrganizationIds } from "@tedix/db/queries/app-aggregate-sources";
import {
	listPreviewSourceAppsByIds,
	type PreviewSourceAppRow,
} from "@tedix/db/queries/apps";
import {
	listToolsForScopePreviewByAppIds,
	type ToolScopePreviewResult,
} from "@tedix/db/queries/tools/app-tools";
import type { App, McpConfig } from "@tedix/db/schema/apps";

type AggregateEntry = {
	slug: string;
	appId: string;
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
	appsById: Map<string, PreviewApp>;
	unavailable: Map<string, string>;
	toolsByAppId: Map<string, ToolScopePreviewResult[]>;
};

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

/** Hydrate each aggregate depth in bulk; recurse only after ownership checks. */
export async function loadPreviewGraph(
	db: DbClient,
	root: App,
): Promise<PreviewGraph> {
	const appsById = new Map<string, PreviewApp>([[root.id, root]]);
	const unavailable = new Map<string, string>();
	const pending = new Set(
		getAggregateApps(getAppMetadataJson(root)?.mcpConfig).map(
			(entry) => entry.appId,
		),
	);

	while (pending.size > 0) {
		const ids = [...pending].filter(
			(id) => !appsById.has(id) && !unavailable.has(id),
		);
		pending.clear();
		if (ids.length === 0) break;
		const candidates = new Map<string, PreviewSourceAppRow>(
			(await listPreviewSourceAppsByIds(db, ids)).map((row) => [row.id, row]),
		);
		const allowedOrganizations = await getAggregateAllowedSourceOrganizationIds(
			db,
			root.organizationId,
			[...candidates.values()].map((row) => row.organizationId),
		);
		for (const id of ids) {
			const source = candidates.get(id);
			if (
				!source ||
				(source.organizationId !== root.organizationId &&
					!allowedOrganizations.has(source.organizationId))
			) {
				unavailable.set(
					id,
					source
						? "aggregate app is outside the allowed preview boundary"
						: "aggregate app not found",
				);
				continue;
			}
			appsById.set(id, source);
			for (const entry of getAggregateApps(
				getAppMetadataJson(source)?.mcpConfig,
			)) {
				pending.add(entry.appId);
			}
		}
	}

	const toolsByAppId = new Map<string, ToolScopePreviewResult[]>();
	for (const tool of await listToolsForScopePreviewByAppIds(db, [
		...appsById.keys(),
	])) {
		const tools = toolsByAppId.get(tool.appId) ?? [];
		tools.push(tool);
		toolsByAppId.set(tool.appId, tools);
	}
	return { appsById, unavailable, toolsByAppId };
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
		const sourceApp = graph.appsById.get(entry.appId);
		if (!sourceApp) {
			skippedSources.push({
				slug: entry.slug,
				reason: graph.unavailable.get(entry.appId) ?? "aggregate app not found",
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

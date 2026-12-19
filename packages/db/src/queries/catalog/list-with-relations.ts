/**
 * App Catalog Queries — List with store listings (relations).
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import { sql } from "drizzle-orm";
import type { App } from "../../schema/apps";
import type { CatalogApp, CatalogStoreListing } from "../../schema/catalog";
import type {
	appCatalogMcpPrompts,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
	appCatalogMcpSkills,
	CatalogMcpTool,
} from "../../schema/catalog-mcp";
import type { DbClient as Database } from "../../client";

// =============================================================================
// LIST WITH STORE LISTINGS (RELATIONS)
// =============================================================================

/**
 * Get catalog details and the oldest linked base app's metadata in one read.
 */
export async function getCatalogAppBySlugWithRelations(
	db: Database,
	slug: string,
): Promise<
	| (CatalogApp & {
			storeListings: CatalogStoreListing[];
			tools: CatalogMcpTool[];
			resources: (typeof appCatalogMcpResources.$inferSelect)[];
			resourceTemplates: (typeof appCatalogMcpResourceTemplates.$inferSelect)[];
			prompts: (typeof appCatalogMcpPrompts.$inferSelect)[];
			skills: (typeof appCatalogMcpSkills.$inferSelect)[];
			baseApp: Pick<App, "metadata"> | null;
	  })
	| null
> {
	// Oldest claim first — duplicates can exist until `app_catalog_slug_unique`
	// is migrated in; resolve to the same row `getCatalogAppBySlug` returns.
	const result = await db.query.appCatalog.findFirst({
		where: { slug },
		orderBy: { createdAt: "asc", id: "asc" },
		with: {
			installedApps: {
				columns: { metadata: true },
				where: { sourceAppId: { isNull: true } },
				orderBy: (app) => sql`${app.createdAt} ASC NULLS FIRST`,
				limit: 1,
			},
			storeListings: {
				orderBy: { lastSyncedAt: "desc" },
			},
			mcpTools: {
				where: { removedAt: { isNull: true } },
				orderBy: { toolName: "asc" },
			},
			mcpResources: {
				where: { removedAt: { isNull: true } },
				orderBy: { uri: "asc" },
			},
			mcpResourceTemplates: {
				where: { removedAt: { isNull: true } },
				orderBy: { name: "asc" },
			},
			mcpPrompts: {
				where: { removedAt: { isNull: true } },
				orderBy: { promptName: "asc" },
			},
			mcpSkills: {
				orderBy: { skillUri: "asc" },
			},
		},
	});
	if (!result) return null;

	// Rename mcpTools → tools to preserve the return type
	const {
		mcpTools,
		mcpResources,
		mcpResourceTemplates,
		mcpPrompts,
		mcpSkills,
		storeListings,
		installedApps,
		...app
	} = result;
	return {
		...app,
		storeListings,
		baseApp: installedApps[0] ?? null,
		tools: mcpTools,
		resources: mcpResources,
		resourceTemplates: mcpResourceTemplates,
		prompts: mcpPrompts,
		skills: mcpSkills,
	};
}

/**
 * App Catalog Queries — Sync catalog tools to app.
 */

import type { ToolWriteCapability } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { apps as schemaApps } from "../../schema/apps";
import type {
	appTools as schemaAppTools,
	ToolReviewDiff,
} from "../../schema/tools";
import type { FirstPartyRelease } from "./catalog-mcp-auth";
import { diffCatalogTools } from "./sync-tools-diff";
import { loadCatalogToolSync } from "./sync-tools-load";
import { writeCatalogToolChanges } from "./sync-tools-write";
import type { ConnectionScope } from "./app-mcp-config";
import type { DbClient as Database } from "../../client";

export interface SyncCatalogToolsToAppOptions {
	catalogAppId: string;
	appId: string;
	mcpServerUrl: string;
	connectionProviderId?: string;
	connectionScope?: ConnectionScope;
	connectionScopes?: string[];
	/**
	 * Operator-declared capabilities keyed by catalog tool name, consulted when
	 * upstream annotations classify nothing. The target app's
	 * `mcpConfig.writeCapabilityOverrides` supplies the same declarations;
	 * this option wins on a name collision.
	 */
	writeCapabilityOverrides?: Record<string, ToolWriteCapability>;
	/** Internal proof from a platform-authenticated scan and main ancestry check; never caller input. */
	firstPartyRelease?: FirstPartyRelease;
	dryRun: boolean;
	disableRemoved?: boolean;
	/** Internal dry-run support for createBaseAppFromCatalog planning. */
	targetAppOverride?: typeof schemaApps.$inferSelect;
	/** Internal dry-run support for createBaseAppFromCatalog planning. */
	existingToolsOverride?: Array<typeof schemaAppTools.$inferSelect>;
}

export interface SyncCatalogToolsToAppResultItem {
	toolName: string;
	action:
		| "created"
		| "updated"
		| "disabled"
		| "skipped"
		| "would_create"
		| "would_update"
		| "would_disable";
	reason?: string;
	rowId?: string;
	schemaSourceHash?: string;
	schemaChanged?: true;
	diff?: ToolReviewDiff;
}

export async function syncCatalogToolsToApp(
	db: Database,
	options: SyncCatalogToolsToAppOptions,
): Promise<{
	catalogAppId: string;
	catalogAppName: string;
	appId: string;
	appName: string;
	organizationId: string;
	mcpServerUrl: string;
	dryRun: boolean;
	results: SyncCatalogToolsToAppResultItem[];
	errors: string[];
	summary: string;
}> {
	const { catalogAppId, appId, dryRun } = options;
	const loaded = await loadCatalogToolSync(db, options);
	const { catalogApp, targetApp, catalogTools, mcpServerUrl } = loaded;
	if (catalogTools.length === 0) {
		return {
			catalogAppId,
			catalogAppName: catalogApp.name,
			appId,
			appName: targetApp.name,
			organizationId: targetApp.organizationId,
			mcpServerUrl,
			dryRun,
			results: [],
			errors: [],
			summary: "No active catalog tools found",
		};
	}

	const changes = await diffCatalogTools(db, options, loaded);
	await writeCatalogToolChanges(db, options, loaded, changes);
	const { results, errors } = changes;

	const created = results.filter(
		(r) => r.action === "created" || r.action === "would_create",
	).length;
	const updated = results.filter(
		(r) => r.action === "updated" || r.action === "would_update",
	).length;
	const disabled = results.filter(
		(r) => r.action === "disabled" || r.action === "would_disable",
	).length;
	const skipped = results.filter((r) => r.action === "skipped").length;
	const prefix = dryRun ? "[DRY RUN] " : "";
	const summary = `${prefix}${created} created, ${updated} updated, ${disabled} disabled, ${skipped} skipped, ${errors.length} rejected (${catalogTools.length} catalog tools)`;

	return {
		catalogAppId,
		catalogAppName: catalogApp.name,
		appId,
		appName: targetApp.name,
		organizationId: targetApp.organizationId,
		mcpServerUrl,
		dryRun,
		results,
		errors,
		summary,
	};
}

import { AUTHZ } from "../../orpc-authorization";
import {
	getCatalogAppChanges,
	getRecentCatalogChanges,
} from "@tedix/db/queries/catalog/change-tracking";
import { fleetCatalogOs } from "./policy-quality";

// =============================================================================
// CHANGELOG PROCEDURE IMPLEMENTATIONS
// =============================================================================

/**
 * Get changelog for a specific app
 * GET /catalog/apps/:id/changelog
 */
export const getAppChangelogCatalog = fleetCatalogOs.getAppChangelog
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { id, limit = 50 } = input;
		const changes = await getCatalogAppChanges(db, id, limit);
		return {
			changes: changes.map((c) => ({
				id: c.id,
				catalogAppId: c.catalogAppId,
				changeType: c.changeType as
					| "added"
					| "removed"
					| "updated"
					| "version_bump",
				fieldName: c.fieldName ?? null,
				oldValue: c.oldValue ?? null,
				newValue: c.newValue ?? null,
				versionBefore: c.versionBefore ?? null,
				versionAfter: c.versionAfter ?? null,
				detectedAt: c.detectedAt,
				syncLogId: c.syncLogId ?? null,
			})),
			total: changes.length,
		};
	});

/**
 * Get recent changes across all apps
 * GET /catalog/changes/recent
 */

/**
 * Get recent changes across all apps
 * GET /catalog/changes/recent
 */
export const getRecentChangesCatalog = fleetCatalogOs.getRecentChanges
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { limit = 100, changeType } = input;
		const changes = await getRecentCatalogChanges(db, {
			limit,
			changeType,
		});
		return {
			changes: changes.map((c) => ({
				id: c.id,
				catalogAppId: c.catalogAppId,
				changeType: c.changeType as
					| "added"
					| "removed"
					| "updated"
					| "version_bump",
				fieldName: c.fieldName ?? null,
				oldValue: c.oldValue ?? null,
				newValue: c.newValue ?? null,
				versionBefore: c.versionBefore ?? null,
				versionAfter: c.versionAfter ?? null,
				detectedAt: c.detectedAt,
				syncLogId: c.syncLogId ?? null,
			})),
			total: changes.length,
		};
	});

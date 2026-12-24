/**
 * App Gating Query Helpers
 * Drizzle ORM queries for organization state resolution and app eligibility.
 */

import { and, eq, sql } from "drizzle-orm";
import { pgTextArray } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { apps, appTools, organizations } from "../schema-pg/core";
import { toolDefinitionIsLive } from "./tool-review-visibility";

// =============================================================================
// ORG STATE
// =============================================================================

/**
 * Fetch non-entitlement organization state used by app gating.
 */
export async function getOrgForGating(db: DbQueryClient, orgId: string) {
	return db
		.select({
			descopeTenantId: organizations.descopeTenantId,
			features: organizations.features,
		})
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1)
		.then((rows) => rows[0] ?? null);
}

/**
 * Fetch enabled tool IDs for an org's installed apps.
 */
export async function getInstalledToolIdsForOrg(
	db: DbQueryClient,
	orgId: string,
) {
	const rows = await db
		.select({ toolId: appTools.toolId })
		.from(appTools)
		.innerJoin(apps, eq(appTools.appId, apps.id))
		.where(
			and(
				eq(apps.organizationId, orgId),
				eq(appTools.enabled, true),
				toolDefinitionIsLive(),
			),
		);
	return rows.map((r) => r.toolId);
}

// =============================================================================
// APP ELIGIBILITY
// =============================================================================

/**
 * Fetch gating metadata for a single app of the organization. Another
 * organization's app reads as missing.
 */
export async function getAppGatingMetadata(
	db: DbQueryClient,
	params: { appId: string; organizationId: string },
) {
	return db
		.select({ gatingMetadata: apps.gatingMetadata })
		.from(apps)
		.where(
			and(
				eq(apps.id, params.appId),
				eq(apps.organizationId, params.organizationId),
			),
		)
		.limit(1)
		.then((rows) => rows[0] ?? null);
}

/**
 * Fetch enabled tool IDs for an app. The caller has already resolved the app
 * within its organization.
 */
export async function getEnabledToolIdsForApp(
	db: DbQueryClient,
	appId: string,
) {
	const rows = await db
		.select({ toolId: appTools.toolId })
		.from(appTools)
		.where(
			and(
				eq(appTools.appId, appId),
				eq(appTools.enabled, true),
				toolDefinitionIsLive(),
			),
		);
	return rows.map((r) => r.toolId);
}

/**
 * Fetch all apps for an org with gating metadata.
 */
export async function getOrgAppsWithGating(db: DbQueryClient, orgId: string) {
	return db
		.select({
			id: apps.id,
			name: apps.name,
			gatingMetadata: apps.gatingMetadata,
		})
		.from(apps)
		.where(eq(apps.organizationId, orgId));
}

/**
 * Fetch apps by IDs with gating metadata.
 * App IDs come from FGA (Descope AuthZ) — caller resolves which apps the tedi operates.
 */
export async function getAppsWithGatingByIds(
	db: DbQueryClient,
	appIds: string[],
	orgId: string,
) {
	if (appIds.length === 0) return [];
	return db
		.select({ id: apps.id, gatingMetadata: apps.gatingMetadata })
		.from(apps)
		.where(
			and(
				sql`${apps.id} = ANY(${pgTextArray([...new Set(appIds)])}::text[])`,
				eq(apps.organizationId, orgId),
			),
		);
}

/**
 * Fetch enabled tools with full details for an app (runtime tools).
 */
export async function getEnabledToolDetailsForApp(
	db: DbQueryClient,
	appId: string,
) {
	return db
		.select({
			toolId: appTools.toolId,
			title: appTools.title,
			description: appTools.description,
			inputSchema: appTools.inputSchema,
		})
		.from(appTools)
		.where(
			and(
				eq(appTools.appId, appId),
				eq(appTools.enabled, true),
				toolDefinitionIsLive(),
			),
		);
}

/**
 * Fetch the authoritative fields used to admit provider-managed Portable
 * WebMCP tools. `writeCapability` is deliberately included instead of
 * inferring safety from a provider-authored profile or a tool name.
 */
export async function getPortableWebMcpToolAdmissions(
	db: DbQueryClient,
	appId: string,
) {
	return db
		.select({
			toolId: appTools.toolId,
			title: appTools.title,
			description: appTools.description,
			inputSchema: appTools.inputSchema,
			writeCapability: appTools.writeCapability,
		})
		.from(appTools)
		.where(
			and(
				eq(appTools.appId, appId),
				eq(appTools.enabled, true),
				toolDefinitionIsLive(),
			),
		);
}

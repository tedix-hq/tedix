/**
 * Cross-organization reads and compare-and-set writes for app reference repair
 * (aggregate-entry app ids, app slug renames, connection-provider relinks).
 *
 * Reads project only the JSON subtrees the repair inspects, so a scan never
 * hydrates whole metadata blobs. Every write is a compare-and-set against the
 * value the plan was computed from: a stale value casts a non-JSON literal to
 * jsonb, which raises inside the batch transaction and rolls the whole batch
 * back (the precedent is `provider-executions.ts`). An applied plan is
 * therefore exactly the returned plan, or nothing.
 */

import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../client";
import { pgTextArray } from "../core-store/pg-sql";
import { appCatalog, apps } from "../schema-pg/tables/access";
import { appTools } from "../schema-pg/tables/apps";
import { batchNonEmpty } from "../utils/batch";
import {
	AGGREGATE_APPS_PATH,
	aggregateArraysPresent,
	aggregateEntryMissingAppId,
	anyAggregateEntry,
	type AppReferenceMetadataPath,
	CONNECTION_PROVIDER_ID_PATH,
	GUIDANCE_SKILL_APPS_PATH,
	INACTIVE_AGGREGATE_APPS_PATH,
	metadataAt,
	OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH,
	scanColumns,
} from "./app-reference-predicates";

export {
	AGGREGATE_APPS_PATH,
	aggregateEntryMissingAppId,
	type AppReferenceMetadataPath,
	CONNECTION_PROVIDER_ID_PATH,
	GUIDANCE_SKILL_APPS_PATH,
	INACTIVE_AGGREGATE_APPS_PATH,
	OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH,
};

/**
 * One app's reference-bearing metadata subtrees, as the raw text
 * `#>>` returns (JSON text for arrays, the bare value for strings).
 * The raw text is also the compare-and-set token for writes.
 */
export type AppReferenceScanRow = {
	id: string;
	organizationId: string;
	slug: string;
	aggregateAppsJson: string | null;
	inactiveAggregateAppsJson: string | null;
	guidanceSkillAppsJson: string | null;
	connectionProviderId: string | null;
	openApiSyncConnectionProviderId: string | null;
};

/** Apps (any organization) whose aggregate entries name `appId` or `slug`. */
export async function listAppsLinkingToApp(
	db: DbClient,
	target: { appId: string; slug: string },
): Promise<AppReferenceScanRow[]> {
	return db
		.select(scanColumns())
		.from(apps)
		.where(
			and(
				aggregateArraysPresent(),
				anyAggregateEntry(
					sql`(value #>> '{appId}'::text[] = ${target.appId} OR value #>> '{slug}'::text[] = ${target.slug})`,
				),
			),
		)
		.orderBy(apps.id);
}

/** Apps whose mcpConfig or aggregate entries reference `providerId`. */
export async function listAppsReferencingConnectionProvider(
	db: DbClient,
	providerId: string,
	options: { organizationId?: string } = {},
): Promise<AppReferenceScanRow[]> {
	return db
		.select(scanColumns())
		.from(apps)
		.where(
			and(
				options.organizationId
					? eq(apps.organizationId, options.organizationId)
					: undefined,
				sql`(${metadataAt(CONNECTION_PROVIDER_ID_PATH)} = ${providerId}
					OR ${metadataAt(OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH)} = ${providerId}
					OR ${anyAggregateEntry(sql`value #>> '{connectionProviderId}'::text[] = ${providerId}`)})`,
			),
		)
		.orderBy(apps.id);
}

export type AppSlugCandidate = {
	id: string;
	organizationId: string;
	slug: string;
};

/**
 * Every app carrying each slug, in any organization, without case folding.
 * With more than one candidate the MCP gateway refuses to resolve the slug
 * unless the organization is known (`getAppByUniqueSlug`,
 * `getAppsBySlugsWithTools`).
 */
export async function listAppSlugCandidates(
	db: DbClient,
	slugs: string[],
): Promise<Map<string, AppSlugCandidate[]>> {
	const bySlug = new Map<string, AppSlugCandidate[]>();
	const unique = [...new Set(slugs.filter(Boolean))];
	const rows = await db
		.select({
			id: apps.id,
			organizationId: apps.organizationId,
			slug: apps.slug,
		})
		.from(apps)
		.where(sql`${apps.slug} = ANY(${pgTextArray(unique)}::text[])`)
		.orderBy(apps.id);
	for (const row of rows) {
		const list = bySlug.get(row.slug) ?? [];
		list.push(row);
		bySlug.set(row.slug, list);
	}
	return bySlug;
}

/**
 * Whether any organization already has an app with this slug. An app's slug is
 * also its `<slug>.mcp.tedix.dev` hostname, so a new slug must be free
 * everywhere, not only inside its own organization.
 */
export async function isAppSlugTaken(
	db: DbClient,
	slug: string,
	options: { exceptOrganizationId?: string } = {},
): Promise<boolean> {
	const normalized = slug.toLowerCase();
	const candidates = await listAppSlugCandidates(db, [normalized]);
	return (candidates.get(normalized) ?? []).some(
		(app) => app.organizationId !== options.exceptOrganizationId,
	);
}

export async function getAppSlugIdentity(
	db: DbClient,
	appId: string,
): Promise<AppSlugCandidate | null> {
	const rows = await db
		.select({
			id: apps.id,
			organizationId: apps.organizationId,
			slug: apps.slug,
		})
		.from(apps)
		.where(eq(apps.id, appId))
		.limit(1);
	return rows[0] ?? null;
}

export type CatalogScanConnectionRow = {
	id: string;
	slug: string | null;
	scanOrganizationId: string | null;
	scanConnectionId: string | null;
};

/** Catalog rows whose scanner borrows `providerId`. */
export async function listCatalogAppsByScanConnection(
	db: DbClient,
	providerId: string,
	options: { organizationId?: string } = {},
): Promise<CatalogScanConnectionRow[]> {
	return db
		.select({
			id: appCatalog.id,
			slug: appCatalog.slug,
			scanOrganizationId: appCatalog.scanOrganizationId,
			scanConnectionId: appCatalog.scanConnectionId,
		})
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.scanConnectionId, providerId),
				options.organizationId
					? eq(appCatalog.scanOrganizationId, options.organizationId)
					: undefined,
			),
		)
		.orderBy(appCatalog.id);
}

export type AppToolConnectionRow = {
	id: string;
	appId: string;
	organizationId: string;
	toolId: string;
	connectionId: string | null;
};

/** Connection-auth tool rows (`config.auth.connectionId`) bound to `providerId`. */
export async function listAppToolsByConnectionProvider(
	db: DbClient,
	providerId: string,
	options: { organizationId?: string } = {},
): Promise<AppToolConnectionRow[]> {
	const toolConnectionId: SQL<string | null> = sql<
		string | null
	>`${appTools.config} #>> '{auth,connectionId}'::text[]`;
	return db
		.select({
			id: appTools.id,
			appId: appTools.appId,
			organizationId: apps.organizationId,
			toolId: appTools.toolId,
			connectionId: toolConnectionId.as("connection_id"),
		})
		.from(appTools)
		.innerJoin(apps, eq(apps.id, appTools.appId))
		.where(
			and(
				sql`${toolConnectionId} = ${providerId}`,
				options.organizationId
					? eq(apps.organizationId, options.organizationId)
					: undefined,
			),
		)
		.orderBy(appTools.id);
}

/**
 * One compare-and-set write. `before` is the exact value the plan read (raw
 * `#>>` text for metadata paths); a row that no longer holds it
 * aborts the batch.
 */
export type AppReferenceWrite =
	| {
			kind: "app_metadata";
			appId: string;
			path: AppReferenceMetadataPath;
			before: string | null;
			/** JSON text (arrays) or a plain string value. */
			after: string;
			afterIsJson: boolean;
	  }
	| { kind: "app_slug"; appId: string; before: string; after: string }
	| {
			kind: "catalog_scan_connection";
			catalogAppId: string;
			before: string;
			after: string;
	  }
	| {
			kind: "app_tool_connection";
			toolRowId: string;
			before: string;
			after: string;
	  };

// Cast through text so postgres.js does not encode serialized JSON a second time.
function postgresReferenceValue(
	column: SQLWrapper,
	path: string[],
	value: unknown,
): SQL {
	let document = sql`coalesce(${column}, '{}'::jsonb)`;
	for (let length = 1; length < path.length; length++) {
		const prefix = pgTextArray(path.slice(0, length));
		document = sql`jsonb_set(${document}, ${prefix}::text[], coalesce(${column} #> ${prefix}::text[], '{}'::jsonb), true)`;
	}
	return sql`jsonb_set(${document}, ${pgTextArray(path)}::text[], ${JSON.stringify(value)}::text::jsonb, true)`;
}

function buildAppReferenceWriteStatement(
	db: DbClient,
	write: AppReferenceWrite,
	now: string,
) {
	// Depend on the row so Postgres cannot evaluate the failing cast while planning.
	const stale = (id: SQL) =>
		sql`(('stale_reference_plan:' || ${id})::jsonb)::text`;
	switch (write.kind) {
		case "app_metadata": {
			const current = metadataAt(write.path);
			const next = postgresReferenceValue(
				apps.metadata,
				write.path.slice(2).split("."),
				write.afterIsJson ? JSON.parse(write.after) : write.after,
			);
			return db
				.update(apps)
				.set({
					metadata: sql`CASE WHEN ${apps.metadata} IS NOT NULL AND ${current} IS NOT DISTINCT FROM ${write.before}::text THEN ${next} ELSE (${stale(sql`${apps.id}`)})::jsonb END`,
					updatedAt: now,
				})
				.where(eq(apps.id, write.appId));
		}
		case "app_slug":
			// Global slug uniqueness is re-checked at write time: a concurrent
			// claim of the new slug aborts the batch instead of duplicating it.
			return db
				.update(apps)
				.set({
					slug: sql`CASE WHEN ${apps.slug} = ${write.before} AND NOT EXISTS (SELECT 1 FROM apps AS taken WHERE taken.slug = ${write.after}) THEN ${write.after} ELSE ${stale(sql`${apps.id}`)} END`,
					updatedAt: now,
				})
				.where(eq(apps.id, write.appId));
		case "catalog_scan_connection":
			return db
				.update(appCatalog)
				.set({
					scanConnectionId: sql`CASE WHEN ${appCatalog.scanConnectionId} = ${write.before} THEN ${write.after} ELSE ${stale(sql`${appCatalog.id}`)} END`,
					updatedAt: now,
				})
				.where(eq(appCatalog.id, write.catalogAppId));
		case "app_tool_connection":
			return db
				.update(appTools)
				.set({
					config: sql`CASE WHEN ${appTools.config} #>> '{auth,connectionId}'::text[] = ${write.before} THEN ${postgresReferenceValue(appTools.config, ["auth", "connectionId"], write.after)} ELSE (${stale(sql`${appTools.id}`)})::jsonb END`,
					updatedAt: now,
				})
				.where(eq(appTools.id, write.toolRowId));
	}
}

/**
 * Most writes one apply may carry. Every apply is a single batch (one
 * transaction), and each statement counts toward the per-invocation query
 * budget; a larger plan must be narrowed (for example by organization).
 */
export const MAX_APP_REFERENCE_WRITES = 500;

/**
 * Apply compare-and-set writes in ONE batch: either every write lands or,
 * if any row no longer holds its planned `before`, none does.
 */
export async function applyAppReferenceWrites(
	db: DbClient,
	writes: AppReferenceWrite[],
): Promise<{ written: number }> {
	if (writes.length === 0) return { written: 0 };
	if (writes.length > MAX_APP_REFERENCE_WRITES) {
		throw new Error(
			`Refusing to apply ${writes.length} reference writes in one batch (max ${MAX_APP_REFERENCE_WRITES})`,
		);
	}
	const now = new Date().toISOString();
	await db.batch(
		batchNonEmpty([
			...(writes.some((write) => write.kind === "app_slug")
				? [
						db
							.select({
								lock: sql`pg_advisory_xact_lock(hashtextextended('tedix.app-reference-slug', 0))`,
							})
							.from(sql`(VALUES (1)) AS reference_lock(value)`),
					]
				: []),
			...writes.map((write) => buildAppReferenceWriteStatement(db, write, now)),
		]),
	);
	return { written: writes.length };
}

import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { appCatalog, apps } from "../schema-pg/tables/access";
import { appTools } from "../schema-pg/tables/apps";
import { connectionInstances } from "../schema-pg/tables/connections";
import {
	CONNECTION_PROVIDER_ID_PATH,
	metadataAt,
	OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH,
} from "./app-reference-predicates";
import { catalogVisibilityConditions } from "./catalog/catalog-visibility";
import { catalogPreparedSql } from "./catalog/vendor-variant-sql";
import {
	personalConnectionEntry,
	readPersonalConnections,
} from "./personal-connection-records";
import { readSharedConnections } from "./shared-connection-records";

const text = (value: ReturnType<typeof sql>) => sql<string | null>`${value}`;

/** The providers of apps that any organization can add from the app gallery. */
async function listGalleryProviderIds(db: DbClient) {
	const listed = and(
		catalogPreparedSql(appCatalog),
		...catalogVisibilityConditions(appCatalog),
	);
	// The gallery installs from a base app: no source and no apps inside it.
	const base = sql`${apps.sourceAppId} IS NULL AND jsonb_path_exists(coalesce(${apps.metadata}, '{}'::jsonb), '$.mcpConfig.aggregateApps[0]') = false`;
	const [appRows, toolRows] = await Promise.all([
		db
			.selectDistinct({
				appProviderId: text(metadataAt(CONNECTION_PROVIDER_ID_PATH)),
				syncProviderId: text(
					metadataAt(OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH),
				),
			})
			.from(apps)
			.innerJoin(appCatalog, eq(appCatalog.id, apps.catalogAppId))
			.where(and(base, listed)),
		db
			.selectDistinct({
				toolProviderId: text(
					sql`${appTools.config} #>> '{auth,connectionId}'::text[]`,
				),
			})
			.from(appTools)
			.innerJoin(apps, eq(apps.id, appTools.appId))
			.innerJoin(appCatalog, eq(appCatalog.id, apps.catalogAppId))
			.where(
				and(
					base,
					listed,
					eq(appTools.enabled, true),
					sql`${appTools.config} #>> '{auth,type}'::text[] = 'connection'`,
				),
			),
	]);
	return [
		...appRows.flatMap((row) => [row.appProviderId, row.syncProviderId]),
		...toolRows.map((row) => row.toolProviderId),
	];
}

/**
 * Providers an organization may see besides the ones it owns or its apps use:
 * those of the app gallery, and those with an account of this organization or,
 * when a person is named, of that person.
 */
export async function readConnectionProviderVisibility(
	db: DbClient,
	{ organizationId, userId }: { organizationId: string; userId?: string },
): Promise<(providerId: string) => boolean> {
	const [gallery, named, shared, personal] = await Promise.all([
		listGalleryProviderIds(db),
		db
			.selectDistinct({ providerId: connectionInstances.providerId })
			.from(connectionInstances)
			.where(
				userId
					? sql`(${connectionInstances.organizationId} = ${organizationId} OR (${connectionInstances.ownerUserId} = ${userId} AND ${connectionInstances.organizationId} IS NULL))`
					: eq(connectionInstances.organizationId, organizationId),
			),
		readSharedConnections(db, organizationId),
		userId ? readPersonalConnections(db, userId) : null,
	]);
	const ids = new Set([
		...gallery,
		...named.map((row) => row.providerId),
		...(shared ?? []),
	]);
	return (id) =>
		ids.has(id) ||
		Boolean(personal?.has(id)) ||
		Boolean(personal?.has(personalConnectionEntry(id, organizationId)));
}

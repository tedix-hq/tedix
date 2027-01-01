import { asc, like, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { apps } from "../schema-pg/tables/access";
import { tedis } from "../schema-pg/tables/tedis";

/** Every organization gateway, oldest first, with what its file reads need. */
export async function listGatewayFileReadRows(db: DbQueryClient) {
	return db
		.select({
			organizationId: sql<string>`${apps.organizationId}`.as("gateway_org_id"),
			slug: apps.slug,
			metadata: apps.metadata,
			hasTedi:
				sql<boolean>`EXISTS (SELECT 1 FROM ${tedis} WHERE ${tedis.organizationId} = ${apps.organizationId})`.as(
					"has_tedi",
				),
		})
		.from(apps)
		.where(like(apps.slug, "%-unified"))
		.orderBy(asc(apps.createdAt), asc(apps.id));
}

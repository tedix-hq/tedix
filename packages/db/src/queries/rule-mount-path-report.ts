/**
 * Owner tool rules and provider identity profiles that are not revoked, with
 * the apps their mount path goes through (Work 1a9dc73c). A rule keeps its path
 * at `mount_descriptor.mount.mountAppIds`, a profile in both of its mounts.
 */
import { asc, isNull, sql } from "drizzle-orm";
import { pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { apps } from "../schema-pg/tables/access";
import {
	tenantProviderIdentityProfiles,
	tenantToolPolicies,
} from "../schema-pg/tables/mcp";

export async function listRuleMountPaths(
	db: DbQueryClient,
	input: { limit: number },
) {
	const rule = tenantToolPolicies;
	const profile = tenantProviderIdentityProfiles;
	const [rules, profiles] = await db.batch([
		db
			.select({
				id: rule.id,
				organizationId: rule.organizationId,
				descriptor: rule.mountDescriptor,
				generationDigest: rule.resourceGenerationDigest,
				path: sql<unknown>`${rule.mountDescriptor} #> '{mount,mountAppIds}'`.as(
					"path",
				),
			})
			.from(rule)
			.where(isNull(rule.revokedAt))
			.orderBy(asc(rule.id))
			.limit(input.limit),
		db
			.select({
				id: profile.id,
				organizationId: profile.organizationId,
				path: sql<unknown>`${profile.mount} -> 'mountAppIds'`.as("path"),
				probePath: sql<unknown>`${profile.probeMount} -> 'mountAppIds'`.as(
					"probe_path",
				),
			})
			.from(profile)
			.where(isNull(profile.revokedAt))
			.orderBy(asc(profile.id))
			.limit(input.limit),
	]);
	return { rules, profiles };
}

/** The slug of each app, and whether it still stores a connection label. */
export function listMountPathApps(db: DbQueryClient, appIds: string[]) {
	return db
		.select({
			id: apps.id,
			slug: apps.slug,
			labelled:
				sql<boolean>`(${apps.metadata} #>> '{mcpConfig,connectionLabel}' IS NOT NULL OR jsonb_path_exists(${apps.metadata}, '$.mcpConfig.aggregateApps[*].connectionLabel ? (@ != null)') OR jsonb_path_exists(${apps.metadata}, '$.mcpConfig.inactiveAggregateApps[*].connectionLabel ? (@ != null)'))`.as(
					"labelled",
				),
		})
		.from(apps)
		.where(sql`${apps.id} = ANY(${pgTextArray(appIds)}::text[])`);
}

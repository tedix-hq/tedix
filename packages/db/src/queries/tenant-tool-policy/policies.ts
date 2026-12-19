import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type NewTenantToolPolicyRow,
	tenantToolPolicies as d1TenantToolPolicies,
	tenantToolPolicyMountRevisions as d1TenantToolPolicyMountRevisions,
} from "../../schema/tenant-tool-policy";
import { tenantPolicySubjectKey } from "./subject-key";

/** Atomically create on an empty mount or replace the latest unrevoked revision. */
export async function replaceTenantToolPolicy(
	db: DbQueryClient,
	row: NewTenantToolPolicyRow,
	expectedRevisionId: string | null,
	regrantRevoked = false,
	recoverDeleted = false,
) {
	const tenantToolPolicies = coreTable(db, d1TenantToolPolicies);
	const tenantToolPolicyMountRevisions = coreTable(
		db,
		d1TenantToolPolicyMountRevisions,
	);
	if (!row.rootAppId || !row.mountedToolId)
		throw new Error("Mount identity is required");
	if ((regrantRevoked || recoverDeleted) && !expectedRevisionId)
		throw new Error("Prior revision identity is required");
	if (regrantRevoked && recoverDeleted)
		throw new Error("Choose one recovery mode");
	const descriptor = row.mountDescriptor as {
		mount?: { sourceToolId?: unknown };
	} | null;
	const sourceToolId = descriptor?.mount?.sourceToolId;
	const subjectKey = tenantPolicySubjectKey(row.mountDescriptor);
	if (!subjectKey) throw new Error("A verified subject is required");
	const expectedId =
		coreStore(db) === "postgres"
			? sql`${expectedRevisionId}::text`
			: sql`${expectedRevisionId}`;
	const [createdRows] = await db.batch([
		db
			.insert(tenantToolPolicies)
			.select(
				// Raw: a FROM-less SELECT gated only by EXISTS fences; Drizzle selects need a FROM.
				sql`SELECT ${row.id}, ${row.organizationId}, ${row.appId}, ${row.rootAppId}, ${row.mountedToolId}, ${row.toolRowId}, ${row.toolDigest}, ${row.ruleDigest}, ${jsonParameter(db, row.mountDescriptor ?? null)}, ${row.mountDigest ?? null}, ${row.resourceGenerationDigest ?? null}, ${jsonParameter(db, row.predicate)}, ${jsonParameter(db, row.effect)}, ${jsonParameter(db, row.policySet ?? null)}, ${row.createdBy}, ${row.createdAt}, ${row.revokedAt ?? null} WHERE (${expectedId} IS NULL AND NOT EXISTS (SELECT 1 FROM tenant_tool_policy_mount_revisions AS existing WHERE existing.organization_id = ${row.organizationId} AND existing.root_app_id = ${row.rootAppId} AND existing.mounted_tool_id = ${row.mountedToolId} AND existing.subject_key = ${subjectKey})) OR (${expectedId} IS NOT NULL AND EXISTS (SELECT 1 FROM tenant_tool_policy_mount_revisions AS fence LEFT JOIN tenant_tool_policies AS previous ON previous.id = fence.policy_id AND previous.organization_id = fence.organization_id WHERE fence.organization_id = ${row.organizationId} AND fence.root_app_id = ${row.rootAppId} AND fence.mounted_tool_id = ${row.mountedToolId} AND fence.subject_key = ${subjectKey} AND fence.policy_id = ${expectedId} AND ((previous.id IS NOT NULL AND previous.revoked_at IS NULL AND ${!regrantRevoked && !recoverDeleted}) OR (previous.id IS NOT NULL AND previous.revoked_at IS NOT NULL AND ${regrantRevoked}) OR (previous.id IS NULL AND ${recoverDeleted})) AND fence.sequence = (SELECT MAX(newer.sequence) FROM tenant_tool_policy_mount_revisions AS newer WHERE newer.organization_id = fence.organization_id AND newer.root_app_id = fence.root_app_id AND newer.mounted_tool_id = fence.mounted_tool_id AND newer.subject_key = fence.subject_key)))`,
			)
			.returning(),
		db
			.insert(tenantToolPolicyMountRevisions)
			.select(
				db
					.select({
						organizationId: sql<string>`${row.organizationId}`.as(
							"organization_id",
						),
						rootAppId: sql<string>`${row.rootAppId}`.as("root_app_id"),
						mountedToolId: sql<string>`${row.mountedToolId}`.as(
							"mounted_tool_id",
						),
						policyId: sql<string>`${row.id}`.as("policy_id"),
						sourceAppId: sql<string>`${row.appId}`.as("source_app_id"),
						sourceToolRowId: sql<string>`${row.toolRowId}`.as(
							"source_tool_row_id",
						),
						sourceToolId: sql<
							string | null
						>`${typeof sourceToolId === "string" && sourceToolId ? sourceToolId : null}`.as(
							"source_tool_id",
						),
						subjectKey: sql<string>`${subjectKey}`.as("subject_key"),
					})
					.from(tenantToolPolicies)
					.where(
						and(
							eq(tenantToolPolicies.id, row.id),
							eq(tenantToolPolicies.organizationId, row.organizationId),
						),
					),
			)
			.returning(),
	]);
	return createdRows[0];
}

export async function listTenantToolPolicies(
	db: DbQueryClient,
	organizationId: string,
) {
	const tenantToolPolicies = coreTable(db, d1TenantToolPolicies);
	return db
		.select()
		.from(tenantToolPolicies)
		.where(eq(tenantToolPolicies.organizationId, organizationId))
		.orderBy(desc(tenantToolPolicies.createdAt))
		.limit(500);
}

/** Latest fences whose policy row is gone; no old grant is restored. */
export async function listDeletedTenantPolicyFences(
	db: DbQueryClient,
	organizationId: string,
) {
	const tenantToolPolicies = coreTable(db, d1TenantToolPolicies);
	const tenantToolPolicyMountRevisions = coreTable(
		db,
		d1TenantToolPolicyMountRevisions,
	);
	const fence = tenantToolPolicyMountRevisions;
	return db
		.select({
			rootAppId: fence.rootAppId,
			mountedToolId: fence.mountedToolId,
			revisionId: fence.policyId,
			sourceAppId: fence.sourceAppId,
			sourceToolId: fence.sourceToolId,
			subjectKey: fence.subjectKey,
		})
		.from(fence)
		.leftJoin(
			tenantToolPolicies,
			and(
				eq(tenantToolPolicies.id, fence.policyId),
				eq(tenantToolPolicies.organizationId, fence.organizationId),
			),
		)
		.where(
			and(
				eq(fence.organizationId, organizationId),
				isNull(tenantToolPolicies.id),
				sql`${fence.sequence} = (SELECT MAX(newer.sequence) FROM tenant_tool_policy_mount_revisions AS newer WHERE newer.organization_id = ${fence.organizationId} AND newer.root_app_id = ${fence.rootAppId} AND newer.mounted_tool_id = ${fence.mountedToolId} AND newer.subject_key ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${fence.subjectKey})`,
			),
		)
		.limit(500);
}

/** Include revocations: a revoked newest revision must never revive an older one. */
export async function findTenantToolPolicyRevisions(
	db: DbQueryClient,
	scope: {
		organizationId: string;
		rootAppId: string;
		mountedToolId: string;
		subjectKey?: string;
	},
) {
	const tenantToolPolicies = coreTable(db, d1TenantToolPolicies);
	const tenantToolPolicyMountRevisions = coreTable(
		db,
		d1TenantToolPolicyMountRevisions,
	);
	const latest = db
		.select({ policyId: tenantToolPolicyMountRevisions.policyId })
		.from(tenantToolPolicyMountRevisions)
		.where(
			and(
				eq(tenantToolPolicyMountRevisions.organizationId, scope.organizationId),
				eq(tenantToolPolicyMountRevisions.rootAppId, scope.rootAppId),
				eq(tenantToolPolicyMountRevisions.mountedToolId, scope.mountedToolId),
				scope.subjectKey === undefined
					? undefined
					: eq(tenantToolPolicyMountRevisions.subjectKey, scope.subjectKey),
			),
		)
		.orderBy(desc(tenantToolPolicyMountRevisions.sequence))
		.limit(1);
	return db
		.select()
		.from(tenantToolPolicies)
		.where(
			and(
				eq(tenantToolPolicies.organizationId, scope.organizationId),
				eq(tenantToolPolicies.id, latest),
			),
		)
		.limit(1);
}

/** Read all current subject fences in one snapshot, including deleted policies. */
export async function findTenantToolPolicySubjectFences(
	db: DbQueryClient,
	scope: { organizationId: string; rootAppId: string; mountedToolId: string },
) {
	const tenantToolPolicies = coreTable(db, d1TenantToolPolicies);
	const tenantToolPolicyMountRevisions = coreTable(
		db,
		d1TenantToolPolicyMountRevisions,
	);
	const fence = tenantToolPolicyMountRevisions;
	return db
		.select({
			subjectKey: fence.subjectKey,
			sequence: fence.sequence,
			policyId: fence.policyId,
			policyRowId: tenantToolPolicies.id,
			revokedAt: tenantToolPolicies.revokedAt,
		})
		.from(fence)
		.leftJoin(
			tenantToolPolicies,
			and(
				eq(tenantToolPolicies.id, fence.policyId),
				eq(tenantToolPolicies.organizationId, fence.organizationId),
			),
		)
		.where(
			and(
				eq(fence.organizationId, scope.organizationId),
				eq(fence.rootAppId, scope.rootAppId),
				eq(fence.mountedToolId, scope.mountedToolId),
				sql`${fence.sequence} = (SELECT MAX(other.sequence) FROM tenant_tool_policy_mount_revisions AS other WHERE other.organization_id = ${fence.organizationId} AND other.root_app_id = ${fence.rootAppId} AND other.mounted_tool_id = ${fence.mountedToolId} AND other.subject_key ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${fence.subjectKey})`,
			),
		)
		.orderBy(fence.subjectKey, fence.sequence);
}

/** Return all current matching subjects so callers can detect ambiguous mounts. */
export async function findTenantToolPolicyCandidatesBySource(
	db: DbQueryClient,
	scope: {
		organizationId: string;
		rootAppId?: string;
		sourceAppId: string;
		sourceToolRowId: string;
		subjectKeys?: string[];
	},
) {
	const tenantToolPolicies = coreTable(db, d1TenantToolPolicies);
	const tenantToolPolicyMountRevisions = coreTable(
		db,
		d1TenantToolPolicyMountRevisions,
	);
	if (
		scope.subjectKeys &&
		(scope.subjectKeys.length < 1 || scope.subjectKeys.length > 2)
	)
		throw new Error("Expected one or two verified subject keys");
	const fence = tenantToolPolicyMountRevisions;
	const latestIds = db
		.select({ id: fence.policyId })
		.from(fence)
		.where(
			and(
				eq(fence.organizationId, scope.organizationId),
				scope.rootAppId ? eq(fence.rootAppId, scope.rootAppId) : undefined,
				scope.subjectKeys
					? or(...scope.subjectKeys.map((key) => eq(fence.subjectKey, key)))
					: undefined,
				sql`${fence.sequence} = (SELECT MAX(other.sequence) FROM tenant_tool_policy_mount_revisions AS other WHERE other.organization_id = ${fence.organizationId} AND other.root_app_id = ${fence.rootAppId} AND other.mounted_tool_id = ${fence.mountedToolId} AND other.subject_key ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${fence.subjectKey})`,
			),
		);
	return db
		.select()
		.from(tenantToolPolicies)
		.where(
			and(
				eq(tenantToolPolicies.organizationId, scope.organizationId),
				scope.rootAppId
					? eq(tenantToolPolicies.rootAppId, scope.rootAppId)
					: undefined,
				eq(tenantToolPolicies.appId, scope.sourceAppId),
				eq(tenantToolPolicies.toolRowId, scope.sourceToolRowId),
				// bound-params: latestIds is a SQL subquery, not a parameter list.
				inArray(tenantToolPolicies.id, latestIds),
			),
		);
}

/** Whether any tool policy was ever recorded in the organization. */
export async function hasTenantToolPolicyFenceInOrganization(
	db: DbQueryClient,
	organizationId: string,
) {
	const tenantToolPolicyMountRevisions = coreTable(
		db,
		d1TenantToolPolicyMountRevisions,
	);
	const rows = await db
		.select({ sequence: tenantToolPolicyMountRevisions.sequence })
		.from(tenantToolPolicyMountRevisions)
		.where(eq(tenantToolPolicyMountRevisions.organizationId, organizationId))
		.limit(1);
	return rows.length > 0;
}

/** A missing pre-migration source binding is unknown and must block fallback. */
export async function hasTenantToolPolicyFenceForSource(
	db: DbQueryClient,
	scope: {
		organizationId: string;
		rootAppId?: string;
		mountedToolId?: string;
		sourceAppId: string;
		sourceToolRowId: string;
		sourceToolId: string;
	},
) {
	const tenantToolPolicyMountRevisions = coreTable(
		db,
		d1TenantToolPolicyMountRevisions,
	);
	const fence = tenantToolPolicyMountRevisions;
	const rows = await db
		.select({ sequence: fence.sequence })
		.from(fence)
		.where(
			and(
				eq(fence.organizationId, scope.organizationId),
				scope.rootAppId ? eq(fence.rootAppId, scope.rootAppId) : undefined,
				sql`${fence.sequence} = (SELECT MAX(other.sequence) FROM tenant_tool_policy_mount_revisions AS other WHERE other.organization_id = ${fence.organizationId} AND other.root_app_id = ${fence.rootAppId} AND other.mounted_tool_id = ${fence.mountedToolId} AND other.subject_key ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${fence.subjectKey})`,
				or(
					isNull(fence.sourceAppId),
					isNull(fence.sourceToolId),
					and(
						eq(fence.sourceAppId, scope.sourceAppId),
						eq(fence.sourceToolId, scope.sourceToolId),
					),
					scope.mountedToolId && scope.rootAppId
						? eq(fence.mountedToolId, scope.mountedToolId)
						: undefined,
				),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export async function revokeTenantToolPolicy(
	db: DbQueryClient,
	scope: { organizationId: string; id: string },
	revokedAt: string,
) {
	const tenantToolPolicies = coreTable(db, d1TenantToolPolicies);
	const [row] = await db
		.update(tenantToolPolicies)
		.set({ revokedAt })
		.where(
			and(
				eq(tenantToolPolicies.organizationId, scope.organizationId),
				eq(tenantToolPolicies.id, scope.id),
				isNull(tenantToolPolicies.revokedAt),
			),
		)
		.returning();
	return row;
}

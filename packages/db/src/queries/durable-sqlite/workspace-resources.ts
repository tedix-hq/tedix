import { and, asc, eq, isNull } from "drizzle-orm";
import type {
	NewOsWorkspaceResourceRow,
	OsWorkspaceResourceRow,
} from "../../schema/os-workspaces";
import { tenantOsWorkspaceResources } from "../../tenant-store/outputs-schema";
import type {
	OsWorkspaceResourceIdentity,
	OsWorkspaceResourceScope,
} from "../os-workspaces/resources";
import type { TenantStoreDb } from "./tenant-store";

/**
 * Active resources with what each one is connected through. Callers decide
 * what a reader may see: `personalOwnerUserId` is for access decisions and is
 * never shown.
 */
export function listWorkspaceResourceSummaries(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
) {
	return db
		.select({
			id: tenantOsWorkspaceResources.id,
			providerResourceId: tenantOsWorkspaceResources.providerResourceId,
			name: tenantOsWorkspaceResources.name,
			kind: tenantOsWorkspaceResources.resourceType,
			status: tenantOsWorkspaceResources.status,
			slot: tenantOsWorkspaceResources.slot,
			providerId: tenantOsWorkspaceResources.providerId,
			connectionScope: tenantOsWorkspaceResources.connectionScope,
			personalOwnerUserId: tenantOsWorkspaceResources.personalOwnerUserId,
			connectionInstanceId: tenantOsWorkspaceResources.connectionInstanceId,
			providerAccess: tenantOsWorkspaceResources.providerAccess,
		})
		.from(tenantOsWorkspaceResources)
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, scope.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, scope.workspaceId),
				eq(tenantOsWorkspaceResources.status, "active"),
			),
		)
		.orderBy(
			asc(tenantOsWorkspaceResources.name),
			asc(tenantOsWorkspaceResources.id),
		)
		.limit(100)
		.all();
}

/** A confirmed upload or replayed Blueprint retains the original resource row. */
export async function ensureOsWorkspaceResource(
	db: TenantStoreDb,
	resource: NewOsWorkspaceResourceRow,
) {
	await db
		.insert(tenantOsWorkspaceResources)
		.values(resource)
		.onConflictDoNothing();
	return getOsWorkspaceResource(db, {
		organizationId: resource.organizationId,
		workspaceId: resource.workspaceId,
		resourceId: resource.id,
	});
}

export async function createOsWorkspaceResource(
	db: TenantStoreDb,
	resource: NewOsWorkspaceResourceRow,
): Promise<OsWorkspaceResourceRow> {
	const [row] = await db
		.insert(tenantOsWorkspaceResources)
		.values(resource)
		.returning();
	if (!row) throw new Error("OS workspace resource insert returned no row");
	return row;
}

export async function getOsWorkspaceResource(
	db: TenantStoreDb,
	params: OsWorkspaceResourceIdentity,
): Promise<OsWorkspaceResourceRow | undefined> {
	const [row] = await db
		.select()
		.from(tenantOsWorkspaceResources)
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, params.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, params.workspaceId),
				eq(tenantOsWorkspaceResources.id, params.resourceId),
			),
		)
		.limit(1);
	return row;
}

export async function updateOsWorkspaceResourceMetadata(
	db: TenantStoreDb,
	params: OsWorkspaceResourceIdentity & {
		metadata: string;
		expectedUpdatedAt: string;
		now: string;
	},
): Promise<OsWorkspaceResourceRow | undefined> {
	const [row] = await db
		.update(tenantOsWorkspaceResources)
		.set({ metadata: params.metadata, updatedAt: params.now })
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, params.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, params.workspaceId),
				eq(tenantOsWorkspaceResources.id, params.resourceId),
				eq(tenantOsWorkspaceResources.updatedAt, params.expectedUpdatedAt),
			),
		)
		.returning();
	return row;
}

export async function renameOsWorkspaceResource(
	db: TenantStoreDb,
	params: OsWorkspaceResourceIdentity & {
		name?: string;
		slot?: string | null;
		expectedUpdatedAt: string;
		now: string;
	},
): Promise<OsWorkspaceResourceRow | undefined> {
	const [row] = await db
		.update(tenantOsWorkspaceResources)
		.set({
			...(params.name === undefined ? {} : { name: params.name }),
			...(params.slot === undefined ? {} : { slot: params.slot }),
			updatedAt: params.now,
		})
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, params.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, params.workspaceId),
				eq(tenantOsWorkspaceResources.id, params.resourceId),
				eq(tenantOsWorkspaceResources.status, "active"),
				eq(tenantOsWorkspaceResources.updatedAt, params.expectedUpdatedAt),
			),
		)
		.returning();
	return row;
}

/** Change only the credential requirement for one active, exact provider object. */
export async function rebindOsWorkspaceResource(
	db: TenantStoreDb,
	params: OsWorkspaceResourceIdentity & {
		connectionScope: OsWorkspaceResourceRow["connectionScope"];
		personalOwnerUserId?: string | null;
		connectionInstanceId?: string | null;
		providerAccess?: { canRead: boolean; canWrite: boolean } | null;
		requiredScopes?: string;
		expectedUpdatedAt: string;
		now: string;
	},
): Promise<OsWorkspaceResourceRow | undefined> {
	const [row] = await db
		.update(tenantOsWorkspaceResources)
		.set({
			connectionScope: params.connectionScope,
			personalOwnerUserId: params.personalOwnerUserId ?? null,
			connectionInstanceId: params.connectionInstanceId ?? null,
			providerAccess: params.providerAccess ?? null,
			...(params.requiredScopes === undefined
				? {}
				: { requiredScopes: params.requiredScopes }),
			updatedAt: params.now,
		})
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, params.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, params.workspaceId),
				eq(tenantOsWorkspaceResources.id, params.resourceId),
				eq(tenantOsWorkspaceResources.status, "active"),
				eq(tenantOsWorkspaceResources.updatedAt, params.expectedUpdatedAt),
			),
		)
		.returning();
	return row;
}

export async function removeOsWorkspaceResource(
	db: TenantStoreDb,
	params: OsWorkspaceResourceIdentity & {
		expectedUpdatedAt: string;
		now: string;
	},
): Promise<OsWorkspaceResourceRow | undefined> {
	const [row] = await db
		.update(tenantOsWorkspaceResources)
		.set({ status: "removed", removedAt: params.now, updatedAt: params.now })
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, params.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, params.workspaceId),
				eq(tenantOsWorkspaceResources.id, params.resourceId),
				eq(tenantOsWorkspaceResources.status, "active"),
				eq(tenantOsWorkspaceResources.updatedAt, params.expectedUpdatedAt),
			),
		)
		.returning();
	return row;
}

/** The organization-scoped reference to one provider object in a Workspace, in any status. */
export async function findOsWorkspaceTenantResource(
	db: TenantStoreDb,
	params: OsWorkspaceResourceScope & {
		providerId: string;
		resourceType: string;
		providerResourceId: string;
	},
): Promise<OsWorkspaceResourceRow | undefined> {
	const [row] = await db
		.select()
		.from(tenantOsWorkspaceResources)
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, params.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, params.workspaceId),
				eq(tenantOsWorkspaceResources.providerId, params.providerId),
				eq(tenantOsWorkspaceResources.connectionScope, "tenant"),
				isNull(tenantOsWorkspaceResources.personalOwnerUserId),
				isNull(tenantOsWorkspaceResources.connectionInstanceId),
				eq(tenantOsWorkspaceResources.resourceType, params.resourceType),
				eq(
					tenantOsWorkspaceResources.providerResourceId,
					params.providerResourceId,
				),
			),
		)
		.limit(1);
	return row;
}

/**
 * Make a removed reference active again, keeping its id. Name, slot,
 * metadata and scopes stay as they were unless given; a slot taken by
 * another reference fails the update as a unique constraint error.
 */
export async function restoreOsWorkspaceResource(
	db: TenantStoreDb,
	params: OsWorkspaceResourceIdentity & {
		now: string;
		replace?: Pick<
			NewOsWorkspaceResourceRow,
			"slot" | "name" | "metadata" | "requiredScopes" | "providerAccess"
		>;
	},
): Promise<OsWorkspaceResourceRow | undefined> {
	const [row] = await db
		.update(tenantOsWorkspaceResources)
		.set({
			...params.replace,
			status: "active",
			removedAt: null,
			updatedAt: params.now,
		})
		.where(
			and(
				eq(tenantOsWorkspaceResources.organizationId, params.organizationId),
				eq(tenantOsWorkspaceResources.workspaceId, params.workspaceId),
				eq(tenantOsWorkspaceResources.id, params.resourceId),
				eq(tenantOsWorkspaceResources.status, "removed"),
			),
		)
		.returning();
	return row;
}

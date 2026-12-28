import {
	ConnectionAllowedResourcesSchema,
	type ConnectionAllowedResources,
} from "@tedix/api-contract/schemas/connection-credentials";
import { organizations } from "../schema-pg/tables/access";
import { connectionInstances } from "../schema-pg/tables/connections";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { ConnectionInstanceRow } from "../schema/connection-instances";
import {
	anyIds,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../core-store/pg-sql";

/** Missing, foreign and mismatched pairs are omitted; callers must deny missing slots. */
export async function listOrganizationConnectionInstances(
	db: DbQueryClient,
	organizationId: string,
	pairs: readonly { providerId: string; id: string }[],
): Promise<
	Array<Pick<ConnectionInstanceRow, "id" | "providerId" | "allowedResources">>
> {
	if (!pairs.length) return [];
	const rows = await buildOrganizationConnectionInstancesStatement(
		db,
		pairs.map(({ providerId, id }) => ({ organizationId, providerId, id })),
	);
	return rows.map(({ id, providerId, allowedResources }) => ({
		id,
		providerId,
		allowedResources,
	}));
}

/**
 * One read for organization-owned instances across several organizations, for
 * `db.batch()` composition. Each triple matches only its own organization, so
 * an instance id never resolves under a different tenant.
 */
export function buildOrganizationConnectionInstancesStatement(
	db: DbQueryClient,
	triples: readonly {
		organizationId: string;
		providerId: string;
		id: string;
	}[],
) {
	const set = JSON.stringify(
		triples.map(({ organizationId, providerId, id }) => ({
			organizationId,
			providerId,
			id,
		})),
	);
	const organizationIds = [
		...new Set(triples.map((triple) => triple.organizationId)),
	];
	const matches = sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${set}::text::jsonb) AS pair(value) WHERE pair.value->>'id' = ${connectionInstances.id} AND pair.value->>'providerId' = ${connectionInstances.providerId} AND pair.value->>'organizationId' = ${connectionInstances.organizationId})`;
	return db
		.select({
			id: connectionInstances.id,
			providerId: connectionInstances.providerId,
			organizationId: connectionInstances.organizationId,
			allowedResources: connectionInstances.allowedResources,
		})
		.from(connectionInstances)
		.where(
			and(anyIds(connectionInstances.organizationId, organizationIds), matches),
		);
}

export type ConnectionOwner =
	| { userId: string; organizationId?: never }
	| { organizationId: string; userId?: never };

function ownerPredicate(owner: ConnectionOwner) {
	return owner.organizationId
		? eq(connectionInstances.organizationId, owner.organizationId)
		: and(
				eq(connectionInstances.ownerUserId, owner.userId!),
				isNull(connectionInstances.organizationId),
			);
}

export async function listConnectionInstances(
	db: DbQueryClient,
	owner: ConnectionOwner,
) {
	return db
		.select()
		.from(connectionInstances)
		.where(ownerPredicate(owner))
		.orderBy(asc(connectionInstances.createdAt), asc(connectionInstances.id))
		.limit(100);
}

/**
 * The accounts of these providers that hold a grant: the organization's and,
 * when a person is named, that person's own. Returns no owner and no grant id.
 */
export async function listConnectedAccounts(
	db: DbQueryClient,
	params: { organizationId: string; userId?: string; providerIds: string[] },
) {
	const providerIds = [...new Set(params.providerIds)];
	const accounts: Array<{
		id: string;
		providerId: string;
		scope: "tenant" | "user";
	}> = [];
	// D1 binds at most 100 values a statement.
	for (let start = 0; start < providerIds.length; start += 50) {
		const rows = await db
			.select({
				id: connectionInstances.id,
				providerId: connectionInstances.providerId,
				organizationId: connectionInstances.organizationId,
				tokenIds: connectionInstances.tokenIds,
				tokenSub: connectionInstances.tokenSub,
			})
			.from(connectionInstances)
			.where(
				and(
					inArray(
						connectionInstances.providerId,
						providerIds.slice(start, start + 50),
					),
					or(
						eq(connectionInstances.organizationId, params.organizationId),
						params.userId
							? and(
									eq(connectionInstances.ownerUserId, params.userId),
									isNull(connectionInstances.organizationId),
								)
							: undefined,
					),
				),
			);
		for (const row of rows)
			if (row.tokenIds.length > 0 && row.tokenSub)
				accounts.push({
					id: row.id,
					providerId: row.providerId,
					scope: row.organizationId ? "tenant" : "user",
				});
	}
	return accounts;
}

export async function getConnectionInstance(
	db: DbQueryClient,
	owner: ConnectionOwner,
	id: string,
	providerId: string,
) {
	const rows = await db
		.select()
		.from(connectionInstances)
		.where(
			and(
				eq(connectionInstances.id, id),
				ownerPredicate(owner),
				eq(connectionInstances.providerId, providerId),
			),
		)
		.limit(1);
	return rows[0];
}

export async function createConnectionInstance(
	db: DbQueryClient,
	params: {
		id: string;
		ownerUserId: string;
		organizationId?: string;
		providerId: string;
		label: string;
		ownerTeam?: string;
		justification?: string;
		dataSensitivity?: typeof connectionInstances.$inferInsert.dataSensitivity;
		allowedResources?: typeof connectionInstances.$inferInsert.allowedResources;
	},
) {
	const now = new Date().toISOString();
	const rows = await db
		.insert(connectionInstances)
		.values({ ...params, tokenIds: [], createdAt: now, updatedAt: now })
		.returning();
	return rows[0]!;
}

/** Organization-scoped resource changes take effect on the next credential lookup. */
export async function setConnectionAllowedResources(
	db: DbQueryClient,
	organizationId: string,
	id: string,
	providerId: string,
	allowedResources: typeof connectionInstances.$inferInsert.allowedResources,
) {
	return db
		.update(connectionInstances)
		.set({ allowedResources, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(connectionInstances.id, id),
				eq(connectionInstances.organizationId, organizationId),
				eq(connectionInstances.providerId, providerId),
			),
		)
		.returning();
}

export async function renameConnectionInstance(
	db: DbQueryClient,
	owner: ConnectionOwner,
	id: string,
	label: string,
) {
	return db
		.update(connectionInstances)
		.set({ label, updatedAt: new Date().toISOString() })
		.where(and(eq(connectionInstances.id, id), ownerPredicate(owner)))
		.returning();
}

/** Atomically pin subject and record exact grant IDs; concurrent reads cannot lose receipts. */
export async function recordConnectionGrant(
	db: DbQueryClient,
	params: {
		owner: ConnectionOwner;
		id: string;
		providerId: string;
		tokenId: string;
		tokenSub?: string;
	},
) {
	return db
		.update(connectionInstances)
		.set({
			tokenIds: sql`CASE WHEN ${connectionInstances.tokenIds} @> jsonb_build_array(${params.tokenId}::text) THEN ${connectionInstances.tokenIds} ELSE ${connectionInstances.tokenIds} || jsonb_build_array(${params.tokenId}::text) END`,
			...(params.tokenSub
				? {
						tokenSub: sql`coalesce(${connectionInstances.tokenSub}, ${params.tokenSub})`,
					}
				: {}),
			problem: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(connectionInstances.id, params.id),
				ownerPredicate(params.owner),
				eq(connectionInstances.providerId, params.providerId),
				params.tokenSub
					? or(
							isNull(connectionInstances.tokenSub),
							eq(connectionInstances.tokenSub, params.tokenSub),
						)
					: isNull(connectionInstances.tokenSub),
			),
		)
		.returning();
}

export async function clearConnectionGrants(
	db: DbQueryClient,
	owner: ConnectionOwner,
	id: string,
) {
	// Keep the slot and subject pin so reconnect cannot silently switch identities.
	return db
		.update(connectionInstances)
		.set({ tokenIds: [], problem: null, updatedAt: new Date().toISOString() })
		.where(and(eq(connectionInstances.id, id), ownerPredicate(owner)))
		.returning();
}

/**
 * Save the outcome of a check per shared account; null means no problem. Leave
 * out an account whose check failed, so it keeps its last known state.
 */
export async function recordSharedAccountChecks(
	db: DbQueryClient,
	organizationId: string,
	checked: ReadonlyMap<string, "missing" | "expired" | null>,
) {
	if (!checked.size) return;
	const problem = sql`(${jsonParameter(Object.fromEntries(checked))} ->> ${connectionInstances.id})`;
	await db
		.update(connectionInstances)
		.set({ problem })
		.where(
			and(
				eq(connectionInstances.organizationId, organizationId),
				anyIds(connectionInstances.id, [...checked.keys()]),
				sql`${connectionInstances.problem} IS DISTINCT FROM ${problem}`,
			),
		);
}

/** Provider limits also cover default API-key connections and every named account. */
export async function getOrganizationConnectionAllowedResources(
	db: DbQueryClient,
	organizationId: string,
	providerId: string,
): Promise<ConnectionAllowedResources | null> {
	const [row] = await db
		.select({
			policy: sql<string | null>`${jsonRead(organizations.metadata, [
				"connectionResourceLimits",
				encodeURIComponent(providerId),
			])}`,
		})
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	if (!row)
		throw new Error(
			"Organization not found while resolving connection resources",
		);
	return row.policy === null
		? null
		: ConnectionAllowedResourcesSchema.parse(JSON.parse(row.policy));
}

export async function setOrganizationConnectionAllowedResources(
	db: DbQueryClient,
	organizationId: string,
	providerId: string,
	allowedResources: ConnectionAllowedResources | null,
) {
	const validated =
		ConnectionAllowedResourcesSchema.nullable().parse(allowedResources);
	const [row] = await db
		.update(organizations)
		.set({
			metadata: jsonWrite(
				organizations.metadata,
				["connectionResourceLimits", encodeURIComponent(providerId)],
				validated,
			),
			updatedAt: new Date().toISOString(),
		})
		.where(eq(organizations.id, organizationId))
		.returning({ id: organizations.id });
	return row;
}

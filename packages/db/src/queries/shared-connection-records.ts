import { and, eq, isNotNull, sql } from "drizzle-orm";
import {
	jsonParameter,
	jsonRead,
	jsonWrite,
	pgTextArray,
} from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";
import { clearRefusedAccounts } from "./refused-accounts";

/**
 * Providers whose unnamed shared account was connected when last seen. The
 * credentials stay in Descope, which cannot list them for an organization, so
 * pages show accounts from this record instead of asking about every provider.
 */
const path = ["sharedConnections"];
const recorded = jsonRead(organizations.metadata, path, "json");

/** Null until a full check of the organization has been recorded. */
export async function readSharedConnections(
	db: DbQueryClient,
	organizationId: string,
): Promise<Set<string> | null> {
	const [row] = await db
		.select({ providerIds: sql<string[] | null>`${recorded}` })
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	return row?.providerIds ? new Set(row.providerIds) : null;
}

/** Record a complete first check. An existing record is newer and is kept. */
export async function createSharedConnections(
	db: DbQueryClient,
	organizationId: string,
	providerIds: readonly string[],
) {
	await db
		.update(organizations)
		.set({ metadata: jsonWrite(organizations.metadata, path, providerIds) })
		.where(and(eq(organizations.id, organizationId), sql`${recorded} IS NULL`));
}

/**
 * Apply changes to an existing record. Without one this does nothing: a
 * partial record would hide the accounts nobody has checked yet. A newly
 * connected account is no longer refused.
 */
export async function updateSharedConnections(
	db: DbQueryClient,
	organizationId: string,
	change: {
		connected?: readonly string[];
		disconnected?: readonly string[];
	},
) {
	const connected = change.connected ?? [];
	const changed = [...connected, ...(change.disconnected ?? [])];
	if (!changed.length) return;
	await db
		.update(organizations)
		.set({
			metadata: sql`jsonb_set(${organizations.metadata}, ${pgTextArray(path)}::text[], ((${recorded}) - ${pgTextArray(changed)}::text[]) || ${jsonParameter(connected)})`,
		})
		.where(
			and(eq(organizations.id, organizationId), sql`${recorded} IS NOT NULL`),
		);
	await clearRefusedAccounts(db, { organizationId }, connected);
}

/** Active organizations that still need a first check, in random order. */
export async function listOrganizationsWithoutSharedConnections(
	db: DbQueryClient,
	limit: number,
): Promise<string[]> {
	const rows = await db
		.select({ id: organizations.id })
		.from(organizations)
		.where(
			and(
				isNotNull(organizations.descopeTenantId),
				sql`${recorded} IS NULL`,
				sql`(${organizations.metadata} ->> 'retiredAt') IS NULL`,
				sql`(${organizations.metadata} ->> 'cancelledAt') IS NULL`,
			),
		)
		.orderBy(sql`random()`)
		.limit(limit);
	return rows.map((row) => row.id);
}

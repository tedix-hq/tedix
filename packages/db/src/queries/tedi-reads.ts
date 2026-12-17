import { and, asc, eq, isNull } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { type Tedi, tedis } from "../schema/tedis";

/**
 * Get tedi by ID.
 *
 * Deliberately resolves retired tedis too. Retirement keeps the worker's
 * memory, rationale and artifacts in D1; audit reads, the retired-estate list
 * and any future restore all need the parent row to still be reachable by id.
 * Callers that must not act on a retired worker check `retiredAt`.
 */
export async function getTediById(
	db: DbClient,
	tediId: string,
): Promise<Tedi | undefined> {
	const table = coreTable(db, tedis);
	const [row] = await db
		.select()
		.from(table)
		.where(eq(table.id, tediId))
		.limit(1);
	return row;
}

/** The ids of a person's own personal tedis that are not retired. */
export async function listPersonalTediIdsOwnedBy(
	db: DbClient,
	organizationId: string,
	ownerUserId: string,
	limit: number,
): Promise<string[]> {
	const table = coreTable(db, tedis);
	const rows = await db
		.select({ id: table.id })
		.from(table)
		.where(
			and(
				eq(table.organizationId, organizationId),
				eq(table.scope, "personal"),
				eq(table.ownerUserId, ownerUserId),
				isNull(table.retiredAt),
			),
		)
		.orderBy(asc(table.createdAt))
		.limit(limit);
	return rows.map((row) => row.id);
}

/** Resolve a tedi only inside the caller's organization boundary. */
export async function getTediByIdForOrganization(
	db: DbClient,
	tediId: string,
	organizationId: string,
): Promise<Tedi | undefined> {
	return db.query.tedis.findFirst({
		where: { id: tediId, organizationId },
	});
}

/**
 * Get only the organizationId for a tedi (lightweight ownership check)
 */
export async function getTediOrganizationId(
	db: DbClient,
	tediId: string,
): Promise<string | undefined> {
	const result = await db.query.tedis.findFirst({
		where: { id: tediId },
		columns: { organizationId: true },
	});
	return result?.organizationId;
}

/**
 * Get tedi by slug within an organization
 */
export async function getTediBySlug(
	db: DbClient,
	organizationId: string,
	slug: string,
): Promise<Tedi | undefined> {
	return db.query.tedis.findFirst({ where: { organizationId, slug } });
}

export async function canonicalTediOwner(
	db: DbClient,
	organizationId: string,
	ownerUserId: string,
): Promise<string> {
	// Prefer the canonical id if it also happens to be another member's subject.
	const member =
		(await db.query.organizationMembers.findFirst({
			where: { organizationId, userId: ownerUserId },
		})) ??
		(await db.query.organizationMembers.findFirst({
			where: { organizationId, descopeUserId: ownerUserId },
		}));
	if (!member?.userId)
		throw new Error(
			"Tedi owner must have a canonical organization member user id",
		);
	return member.userId;
}

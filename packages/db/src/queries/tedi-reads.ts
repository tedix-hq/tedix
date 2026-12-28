import { isMemberSubject } from "./member-subject";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { DbClient } from "../client";
import type { Tedi } from "../schema/tedis";
import { tedis } from "../schema-pg/tables/tedis";

/**
 * Get tedi by ID.
 *
 * Deliberately resolves retired tedis too. Retirement keeps the worker's
 * memory, rationale and artifacts; audit reads, the retired-estate list
 * and any future restore all need the parent row to still be reachable by id.
 * Callers that must not act on a retired worker check `retiredAt`.
 */
export async function getTediById(
	db: DbClient,
	tediId: string,
): Promise<Tedi | undefined> {
	const [row] = await db
		.select()
		.from(tedis)
		.where(eq(tedis.id, tediId))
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
	const rows = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				eq(tedis.scope, "personal"),
				eq(tedis.ownerUserId, ownerUserId),
				isNull(tedis.retiredAt),
			),
		)
		.orderBy(asc(tedis.createdAt))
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
			where: {
				organizationId,
				RAW: (person) => isMemberSubject(person.userId, ownerUserId),
			},
		}));
	if (!member?.userId)
		throw new Error(
			"Tedi owner must have a canonical organization member user id",
		);
	return member.userId;
}

import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillEntries } from "../../schema-pg/tables/skills";
import type { SkillEntry } from "../../schema/cognitive";

/**
 * Apply supersedes logic: when a tedi-specific skill overrides a baseline,
 * remove the baseline from the result set. Tedi overrides win.
 */
export function applySupersedes<
	T extends Pick<SkillEntry, "id" | "supersedesId">,
>(skills: T[]): T[] {
	const supersededIds = new Set<string>();
	for (const skill of skills) {
		if (skill.supersedesId) {
			supersededIds.add(skill.supersedesId);
		}
	}
	if (supersededIds.size === 0) return skills;
	return skills.filter((s) => !supersededIds.has(s.id));
}

export async function getSkillEntry(
	db: DbClient,
	id: string,
	orgId?: string,
): Promise<SkillEntry | undefined> {
	const conditions = [eq(skillEntries.id, id)];
	if (orgId) {
		conditions.push(eq(skillEntries.organizationId, orgId));
	}
	const rows = await db
		.select()
		.from(skillEntries)
		.where(and(...conditions))
		.limit(1);
	return rows[0];
}

export async function getSkillEntryBySlug(
	db: DbClient,
	orgId: string,
	slug: string,
): Promise<SkillEntry | undefined> {
	// Multiple rows can share a slug. Prefer the highest revision, then the
	// most recently created, so callers don't load stale skill content.
	return db.query.skillEntries.findFirst({
		where: { organizationId: orgId, slug },
		orderBy: { revision: "desc", createdAt: "desc" },
	});
}

/** Return any live owner of a slug, independent of archived revision ordering. */
export async function getNonArchivedSkillEntryBySlug(
	db: DbClient,
	orgId: string,
	slug: string,
): Promise<SkillEntry | undefined> {
	const rows = await db
		.select()
		.from(skillEntries)
		.where(
			and(
				eq(skillEntries.organizationId, orgId),
				eq(skillEntries.slug, slug),
				ne(skillEntries.lifecycleState, "archived"),
			),
		)
		.orderBy(desc(skillEntries.revision), desc(skillEntries.createdAt))
		.limit(1);
	return rows[0];
}

export function readableSkillCondition(tediId?: string) {
	const orgVisible = and(
		isNull(skillEntries.tediId),
		ne(skillEntries.visibility, "private"),
	)!;
	if (tediId) {
		return or(orgVisible, eq(skillEntries.tediId, tediId))!;
	}
	return orgVisible;
}

export type SkillReadabilitySubject = Pick<SkillEntry, "tediId" | "visibility">;

export function isSkillReadableByTedi(
	entry: SkillReadabilitySubject,
	tediId?: string,
): boolean {
	if (tediId && entry.tediId === tediId) return true;
	return entry.tediId == null && entry.visibility !== "private";
}

export async function getSkillEntryForMcp(
	db: DbClient,
	orgId: string,
	input: { id?: string; slug?: string; tediId?: string },
): Promise<SkillEntry | undefined> {
	const entry = input.id
		? await getSkillEntry(db, input.id, orgId)
		: input.slug
			? await getSkillEntryBySlug(db, orgId, input.slug)
			: undefined;
	if (!entry) return undefined;
	return isSkillReadableByTedi(entry, input.tediId) ? entry : undefined;
}

/** Canonical eligible candidates; bounded IDs and tenant/readability enforced in SQL. */
export async function listRankableSkillEntries(
	db: DbClient,
	orgId: string,
	tediId: string,
	ids: readonly string[],
): Promise<SkillEntry[]> {
	if (!ids.length) return [];
	if (ids.length > 40) throw new Error("Too many skill candidates");
	return db
		.select()
		.from(skillEntries)
		.where(
			and(
				eq(skillEntries.organizationId, orgId),
				// bound-params: IDs are rejected above 40, leaving room for tenant, visibility, and lifecycle binds.
				inArray(skillEntries.id, [...ids]),
				readableSkillCondition(tediId),
				inArray(skillEntries.lifecycleState, [
					"active",
					"proven",
					"crystallized",
				]),
			),
		);
}

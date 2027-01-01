/**
 * Temporary cover for one schedule: a teammate who hears of its failures until
 * a chosen time. Nothing runs when it ends; readers compare `coverUntil` with
 * the clock. The tedi, the cadence, the accounts and decision routing stay.
 */

import { and, eq, isNotNull } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema-pg/tables/access";
import { skillSchedules } from "../../schema-pg/tables/skills";
import { isMember } from "../member-subject";

export interface ScheduleCoverPerson {
	userId: string;
	name: string;
}

/** An active person of this organization, by membership or sign-in id. */
export async function getScheduleCoverPerson(
	db: DbQueryClient,
	organizationId: string,
	userId: string,
): Promise<ScheduleCoverPerson | null> {
	const [row] = await db
		.select({
			userId: organizationMembers.userId,
			name: organizationMembers.name,
			email: organizationMembers.email,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				isNotNull(organizationMembers.userId),
				isMember(organizationMembers.userId, userId),
			),
		)
		.limit(1);
	return row?.userId
		? { userId: row.userId, name: row.name || row.email || "A teammate" }
		: null;
}

/** The cover in force at `now`; null once it ends or the person has left. */
export async function activeScheduleCover(
	db: DbQueryClient,
	organizationId: string,
	schedule: { coverUserId?: string | null; coverUntil?: string | null },
	now: string,
): Promise<(ScheduleCoverPerson & { until: string }) | null> {
	const { coverUserId, coverUntil } = schedule;
	if (!coverUserId || !coverUntil || coverUntil <= now) return null;
	const person = await getScheduleCoverPerson(db, organizationId, coverUserId);
	return person ? { ...person, until: coverUntil } : null;
}

export async function setSkillScheduleCover(
	db: DbQueryClient,
	input: {
		organizationId: string;
		skillId: string;
		cover: { userId: string; until: string; setBy: string } | null;
	},
): Promise<void> {
	await db
		.update(skillSchedules)
		.set({
			coverUserId: input.cover?.userId ?? null,
			coverUntil: input.cover?.until ?? null,
			coverSetBy: input.cover?.setBy ?? null,
		})
		.where(
			and(
				eq(skillSchedules.skillId, input.skillId),
				eq(skillSchedules.organizationId, input.organizationId),
			),
		);
}

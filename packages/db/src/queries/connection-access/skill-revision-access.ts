import { needsMoreAccess } from "@tedix/api-contract/utils/skill-manifest";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import {
	organizationMembers,
	organizations,
} from "../../schema-pg/tables/access";
import { users } from "../../schema-pg/tables/organizations";
import { skillEntries } from "../../schema-pg/tables/skills";
import type { SkillEntry } from "../../schema/cognitive";

/** The most skills one list of who can use a connection holds. */
const LIST_LIMIT = 100;

/**
 * Connection owners allow a skill at one revision. A new revision that needs
 * nothing more joins every list that names the one before it; a revision that
 * needs more waits for the owner. The earlier revision stays, since a run or an
 * event trigger can still be pinned to it. Run in the batch that writes the
 * skill, after that write.
 */
export function keepSkillConnectionAccess(
	db: DbClient,
	before: Pick<
		SkillEntry,
		"id" | "organizationId" | "revision" | "content" | "tediId"
	>,
	after: Partial<Pick<SkillEntry, "revision" | "content" | "tediId">>,
) {
	const revision = after.revision ?? before.revision;
	if (
		revision === before.revision ||
		(after.tediId !== undefined && after.tediId !== before.tediId) ||
		needsMoreAccess(before.content, after.content ?? before.content)
	)
		return [];
	const id = sql`${before.id}::text`;
	const from = sql`jsonb_build_array(jsonb_build_object('id', ${id}, 'revision', ${before.revision}::bigint))`;
	const to = sql`jsonb_build_array(jsonb_build_object('id', ${id}, 'revision', ${revision}::bigint))`;
	const written = sql`EXISTS (SELECT 1 FROM ${skillEntries} written WHERE written.id = ${before.id} AND written.revision = ${revision} AND written.xmin = pg_current_xact_id()::xid)`;
	const joins = sql`jsonb_typeof(list.value -> 'skills') = 'array' AND list.value -> 'skills' @> ${from} AND NOT list.value -> 'skills' @> ${to}`;
	// A full list drops this skill's earlier revisions to make room.
	const skills = sql`CASE WHEN jsonb_array_length(list.value -> 'skills') < ${LIST_LIMIT} THEN list.value -> 'skills' ELSE (SELECT coalesce(jsonb_agg(item), '[]'::jsonb) FROM jsonb_array_elements(list.value -> 'skills') item WHERE item ->> 'id' <> ${id}) END || ${to}`;
	const update = (metadata: PgColumn) => {
		const lists = sql`${metadata} -> 'connectionConsumerGrants'`;
		const each = sql`jsonb_each(CASE WHEN jsonb_typeof(${lists}) = 'object' THEN ${lists} ELSE '{}'::jsonb END) list`;
		return {
			set: {
				metadata: sql`jsonb_set(${metadata}, '{connectionConsumerGrants}', (SELECT jsonb_object_agg(list.key, CASE WHEN ${joins} THEN jsonb_set(list.value, '{skills}', ${skills}) ELSE list.value END) FROM ${each}))`,
				updatedAt: new Date().toISOString(),
			},
			where: (scope: SQL) =>
				and(scope, written, sql`EXISTS (SELECT 1 FROM ${each} WHERE ${joins})`),
		};
	};
	const shared = update(organizations.metadata);
	const personal = update(users.metadata);
	return [
		db
			.update(organizations)
			.set(shared.set)
			.where(shared.where(eq(organizations.id, before.organizationId))),
		db
			.update(users)
			.set(personal.set)
			.where(
				personal.where(
					sql`${users.id} IN (SELECT ${organizationMembers.userId} FROM ${organizationMembers} WHERE ${organizationMembers.organizationId} = ${before.organizationId})`,
				),
			),
	];
}

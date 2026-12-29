import { memoryFacts } from "../../schema-pg/tables/memory";

import { and, desc, eq, gte, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

function organizationVisible(): SQL {
	return sql`(${memoryFacts.visibility} <> 'private' OR ${memoryFacts.visibility} IS NULL)`;
}

export function lessonPredicate(
	db: DbQueryClient,
	scope: TenantScope,
	viewerUserId: string | null,
): SQL {
	const { organizationId } = normalizeTenantScope(scope);
	const topicKey = sql`${memoryFacts.topicKey} COLLATE "C"`;
	return and(
		eq(memoryFacts.organizationId, organizationId),
		gte(topicKey, "learning-feed:"),
		lt(topicKey, "learning-feed;"),
		isNull(memoryFacts.validTo),
		or(
			and(isNull(memoryFacts.tediId), organizationVisible()),
			viewerUserId
				? and(
						eq(memoryFacts.visibility, "private"),
						sql`${memoryFacts.metadata} #>> '{learningFeed,ownerUserId}' = ${viewerUserId}`,
					)
				: sql`false`,
		),
	)!;
}

export async function getRule(
	db: DbQueryClient,
	scope: TenantScope,
	viewerUserId: string | null,
	id: string,
) {
	const [row] = await db
		.select()
		.from(memoryFacts)
		.where(
			and(lessonPredicate(db, scope, viewerUserId), eq(memoryFacts.id, id)),
		)
		.limit(1);
	return row ?? null;
}

export async function listRules(
	db: DbQueryClient,
	scope: TenantScope,
	viewerUserId: string | null,
	options: {
		scope?: "organization" | "personal";
		state?: "pending" | "active" | "retired" | "rejected";
		excludeProposedChanges?: boolean;
		limit: number;
		offset: number;
	},
) {
	const state = sql`CASE WHEN ${memoryFacts.archivedAt} IS NOT NULL THEN 'retired' WHEN ${memoryFacts.reviewStatus} = 'confirmed' AND ${memoryFacts.status} = 'active' AND ${memoryFacts.usePolicy} IN ('can_use_as_instruction', 'requires_user_confirmation') THEN 'active' WHEN ${memoryFacts.reviewStatus} = 'pending' THEN 'pending' ELSE 'rejected' END`;
	const waiting = sql`(${state} = 'pending' OR (${memoryFacts.archivedAt} IS NULL AND ${memoryFacts.metadata} #> '{managedRule,proposal}' IS NOT NULL))`;
	return db
		.select()
		.from(memoryFacts)
		.where(
			and(
				lessonPredicate(db, scope, viewerUserId),
				options.scope === "personal"
					? eq(memoryFacts.visibility, "private")
					: options.scope === "organization"
						? organizationVisible()
						: undefined,
				options.state === "pending" && !options.excludeProposedChanges
					? waiting
					: options.state
						? sql`${state} = ${options.state}`
						: undefined,
			),
		)
		.orderBy(
			// What waits for a person comes first, on every page.
			sql`${waiting} DESC`,
			desc(memoryFacts.updatedAt),
			desc(memoryFacts.id),
		)
		.limit(options.limit + 1)
		.offset(options.offset);
}

/**
 * One value for all that owners and admins decided on the team's rules: every
 * wording they approved or retired, each counted once. An agent changing a
 * rule that waits, or proposing a change to one in use, leaves it as it is.
 */
export function teamRuleDecisions(db: DbQueryClient, scope: TenantScope) {
	const { content, id, metadata, reviewStatus } = memoryFacts;
	const retired = sql`coalesce(${metadata} #>> '{learningFeed,retired}' = 'true', false)`;
	const decided = sql`jsonb_build_array(
		${retired},
		${metadata} #> '{learningFeed,retiredTexts}',
		ARRAY(
			SELECT DISTINCT wording FROM (
				SELECT CASE WHEN ${retired} OR ${reviewStatus} IS DISTINCT FROM 'pending' THEN ${content} END AS wording
				UNION ALL
				SELECT revision ->> 'value' FROM jsonb_path_query(${metadata}, '$.memoryAdapterRevisions[*] ? (@.review == "approved")') revision
			) wordings WHERE wording IS NOT NULL ORDER BY wording
		))`;
	return db
		.select({
			value:
				sql<string>`md5(coalesce(string_agg(${id} || ${decided}::text, ',' ORDER BY ${id}) FILTER (WHERE ${decided} <> '[false, null, []]'::jsonb), ''))`.as(
					"value",
				),
		})
		.from(memoryFacts)
		.where(lessonPredicate(db, scope, null));
}

export async function readTeamRuleDecisions(
	db: DbQueryClient,
	scope: TenantScope,
): Promise<string> {
	const [row] = await teamRuleDecisions(db, scope);
	return row!.value;
}

/**
 * Every managed rule, also one that waits or is retired: miners cannot rewrite
 * them. A team rule that waits does not hold back a person's own lessons.
 */
export async function listRuleMiningGuards(
	db: DbQueryClient,
	scope: TenantScope,
	ownerUserId: string | null,
) {
	return db
		.select({
			id: memoryFacts.id,
			topicKey: memoryFacts.topicKey,
			content: memoryFacts.content,
			reviewStatus: memoryFacts.reviewStatus,
			metadata: memoryFacts.metadata,
		})
		.from(memoryFacts)
		.where(
			and(
				lessonPredicate(db, scope, ownerUserId),
				sql`${memoryFacts.metadata} #> '{managedRule}' IS NOT NULL`,
			),
		);
}

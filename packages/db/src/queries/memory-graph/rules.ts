import { memoryFacts } from "../../schema-pg/core";

import { and, desc, eq, gte, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

function organizationVisible(): SQL {
	return sql`(${memoryFacts.visibility} <> 'private' OR ${memoryFacts.visibility} IS NULL)`;
}

function lessonPredicate(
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
				options.state === "pending"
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

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { memoryFacts } from "../../schema-pg/tables/memory";

import type { DbQueryClient } from "../../query-client";

import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

export interface ApprovedAgentLessonRow {
	id: string;
	/** The lesson's lineage: a newer lesson that supersedes it keeps the key. */
	topicKey: string | null;
	content: string;
	priority: "core" | "active" | "background" | null;
	confidence: number;
	metadata: Record<string, JsonValue> | null;
	createdAt: string | null;
	updatedAt: string | null;
}

export function lessonTopicStartsWith(db: DbQueryClient, prefix: string) {
	const topicKey = sql`${memoryFacts.topicKey} COLLATE "C"`;
	const last = prefix.charCodeAt(prefix.length - 1);
	const end = prefix.slice(0, -1) + String.fromCharCode(last + 1);
	return and(gte(topicKey, prefix), lt(topicKey, end));
}

export type ApprovedLessonOptions = {
	viewerUserId?: string | null;
	limit?: number;
	personalOnly?: boolean;
};

export function approvedLessonLimit(limit?: number): number {
	const requested = limit ?? 200;
	return Number.isNaN(requested)
		? 200
		: Math.max(1, Math.min(500, Math.trunc(requested)));
}

export function approvedLessonFilter(
	db: DbQueryClient,
	orgId: string,
	topicPrefix: string,
	options: ApprovedLessonOptions,
) {
	const owner = sql`${memoryFacts.metadata} #>> '{learningFeed,ownerUserId}'`;
	const orgWide = and(
		isNull(memoryFacts.tediId),
		or(
			sql`(${memoryFacts.visibility} NOT IN ('private', 'workspace') OR ${memoryFacts.visibility} IS NULL)`,
			sql`${owner} IS NULL`,
		),
	);
	return and(
		eq(memoryFacts.organizationId, orgId),
		lessonTopicStartsWith(db, topicPrefix),
		options.personalOnly
			? and(
					eq(memoryFacts.visibility, "private"),
					options.viewerUserId
						? sql`${owner} = ${options.viewerUserId}`
						: sql`false`,
				)
			: options.viewerUserId
				? or(orgWide, sql`${owner} = ${options.viewerUserId}`)
				: orgWide,
		// Literal predicates let Postgres use the partial index
		// idx_memory_facts_org_confirmed_lessons.
		sql`${memoryFacts.reviewStatus} = 'confirmed'`,
		sql`${memoryFacts.status} = 'active'`,
		// A confirmed lesson is delivered; one restricted to evidence or
		// barred from injection is not.
		inArray(memoryFacts.usePolicy, [
			"can_use_as_instruction",
			"requires_user_confirmation",
		]),
		isNull(memoryFacts.archivedAt),
		isNull(memoryFacts.validTo),
	);
}

/**
 * Approved team lessons for local coding-agent sessions.
 *
 * A lesson is a fact whose topic key starts with the given prefix
 * (`learning-feed:`). Only approved lessons are returned: org-wide ones (no
 * tedi, not a personal lesson) plus the viewer's own personal lessons,
 * `review_status = confirmed`, `status = active`, a use policy that allows
 * injection, not archived and not invalidated (superseded facts carry
 * `valid_to`). The prefix is a range on the partial
 * `idx_memory_facts_org_confirmed_lessons` (organization, topic key over
 * confirmed, active, live facts), so the scan never reads pending, archived
 * or superseded lessons.
 *
 * A personal lesson carries `metadata.learningFeed.ownerUserId` and
 * `visibility = private`; it reaches only that user, also when it was routed
 * into a tedi's brain. A reviewer who widens it to `org` (or `shared`) makes
 * it an org-wide lesson, provided no tedi owns it.
 */
export function buildApprovedAgentLessonsStatement(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	options: ApprovedLessonOptions = {},
) {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select({
			id: memoryFacts.id,
			topicKey: memoryFacts.topicKey,
			content: memoryFacts.content,
			priority: memoryFacts.priority,
			confidence: memoryFacts.confidence,
			metadata: memoryFacts.metadata,
			createdAt: memoryFacts.createdAt,
			updatedAt: memoryFacts.updatedAt,
		})
		.from(memoryFacts)
		.where(approvedLessonFilter(db, orgId, topicPrefix, options))
		.orderBy(desc(memoryFacts.confidence), desc(memoryFacts.updatedAt))
		.limit(approvedLessonLimit(options.limit));
}

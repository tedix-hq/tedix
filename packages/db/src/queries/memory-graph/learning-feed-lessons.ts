import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { memoryFacts } from "../../schema-pg/tables/memory";

import type { DbQueryClient } from "../../query-client";

import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { prefixedColumns } from "../../utils/select";
import {
	type ApprovedLessonOptions,
	approvedLessonFilter,
	approvedLessonLimit,
	lessonTopicStartsWith,
} from "./agent-lesson-statements";
import { notWaitingRule } from "./recall-query";

export interface StaleLearningFeedLessonRow {
	id: string;
	reviewStatus: string | null;
	metadata: Record<string, JsonValue> | null;
}

export interface CurrentLearningFeedLessonRow {
	id: string;
	topicKey: string | null;
	content: string;
	reviewStatus: string | null;
	metadata: Record<string, JsonValue> | null;
	priority?: "core" | "active" | "background" | null;
	confidence?: number;
}

/**
 * Every current (not archived, not invalidated) lesson under the prefix, for
 * the miner's cross-lesson consolidation. The caller decides which it may edit.
 */
export async function listCurrentLearningFeedLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	limit = 500,
	ownerUserId?: string,
	/** Before the limit: leave out lessons that wait for approval. */
	inUseOnly = false,
): Promise<CurrentLearningFeedLessonRow[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select({
			id: memoryFacts.id,
			topicKey: memoryFacts.topicKey,
			content: memoryFacts.content,
			reviewStatus: memoryFacts.reviewStatus,
			metadata: memoryFacts.metadata,
			priority: memoryFacts.priority,
			confidence: memoryFacts.confidence,
		})
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				ownerUserId
					? sql`${memoryFacts.metadata} #>> '{learningFeed,ownerUserId}' = ${ownerUserId}`
					: undefined,
				lessonTopicStartsWith(db, topicPrefix),
				inUseOnly ? notWaitingRule() : undefined,
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
			),
		)
		.orderBy(desc(memoryFacts.updatedAt), desc(memoryFacts.id))
		.limit(limit);
}

/**
 * A lesson as session feedback compares it: its text and only the metadata
 * the comparison reads (the repository scope and the evidence sources), not
 * the whole metadata document.
 */
export interface LessonComparisonRow {
	id: string;
	content: string;
	metadata: Record<string, JsonValue> | null;
}

function lessonComparisonColumns() {
	return {
		id: memoryFacts.id,
		content: memoryFacts.content,
		repo: sql<
			string | null
		>`${memoryFacts.metadata} #>> '{learningFeed,scope,repo}'`.as(
			"comparison_repo",
		),
		evidence: sql<
			string | null
		>`(${memoryFacts.metadata} #> '{learningFeed,evidence}')::text`.as(
			"comparison_evidence",
		),
	};
}

function lessonComparisonRow(row: {
	id: string;
	content: string;
	repo: string | null;
	evidence: string | null;
}): LessonComparisonRow {
	let evidence: JsonValue | undefined;
	try {
		evidence = row.evidence == null ? undefined : JSON.parse(row.evidence);
	} catch {
		evidence = undefined;
	}
	const learningFeed: Record<string, JsonValue> = {};
	if (row.repo != null) learningFeed.scope = { repo: row.repo };
	if (evidence !== undefined) learningFeed.evidence = evidence;
	return {
		id: row.id,
		content: row.content,
		metadata: Object.keys(learningFeed).length ? { learningFeed } : null,
	};
}

/**
 * The owner's current lessons under the prefix (the rows
 * `listCurrentLearningFeedLessons` returns), narrowed to what session
 * feedback compares a new rule against.
 */
export async function listCurrentLessonsForComparison(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	ownerUserId: string,
	limit = 500,
): Promise<LessonComparisonRow[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const rows = await db
		.select(lessonComparisonColumns())
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				sql`${memoryFacts.metadata} #>> '{learningFeed,ownerUserId}' = ${ownerUserId}`,
				lessonTopicStartsWith(db, topicPrefix),
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
			),
		)
		.orderBy(desc(memoryFacts.updatedAt), desc(memoryFacts.id))
		.limit(limit);
	return rows.map(lessonComparisonRow);
}

/**
 * The approved lessons the viewer receives (the rows
 * `listApprovedAgentLessons` selects), narrowed to what session feedback
 * compares a new rule against. It skips the evidence check: a lesson held
 * for re-distillation still covers its rule, and the check's writes do not
 * belong in a comparison read.
 */
export async function listApprovedLessonsForComparison(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	options: Omit<ApprovedLessonOptions, "personalOnly"> = {},
): Promise<LessonComparisonRow[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const rows = await db
		.select(lessonComparisonColumns())
		.from(memoryFacts)
		.where(approvedLessonFilter(db, orgId, topicPrefix, options))
		.orderBy(desc(memoryFacts.confidence), desc(memoryFacts.updatedAt))
		.limit(approvedLessonLimit(options.limit));
	return rows.map(lessonComparisonRow);
}

/**
 * Current (not archived, not invalidated) lessons under the prefix whose
 * `metadata.learningFeed.lastEventAt` is before `before`. Those a person
 * reviewed or retired stay, so they are left out before the limit; the caller
 * decides which of the others it may archive.
 */
export async function listStaleLearningFeedLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	before: string,
	limit = 200,
): Promise<StaleLearningFeedLessonRow[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select({
			id: memoryFacts.id,
			reviewStatus: memoryFacts.reviewStatus,
			metadata: memoryFacts.metadata,
		})
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				lessonTopicStartsWith(db, topicPrefix),
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
				sql`${memoryFacts.metadata} #>> '{learningFeed,lastEventAt}' < ${before}`,
				sql`${memoryFacts.metadata} #> '{memoryLifecycle,lastReview}' IS NULL`,
				sql`${memoryFacts.metadata} #> '{learningFeed,retired}' IS NULL`,
			),
		)
		.orderBy(desc(memoryFacts.updatedAt), desc(memoryFacts.id))
		.limit(limit);
}

/**
 * Archived lessons under this exact topic key. A lesson a person archived
 * still covers its decisions: the miner must not learn them again.
 */
export async function listArchivedLearningFeedLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicKey: string,
	limit = 50,
): Promise<StaleLearningFeedLessonRow[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select({
			id: memoryFacts.id,
			reviewStatus: memoryFacts.reviewStatus,
			metadata: memoryFacts.metadata,
		})
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.topicKey, topicKey),
				isNotNull(memoryFacts.archivedAt),
			),
		)
		.orderBy(desc(memoryFacts.updatedAt), desc(memoryFacts.id))
		.limit(limit);
}

/**
 * One person's archived lessons under the prefix. A lesson a person archived
 * still covers its decisions and its rules: the miner must not learn them
 * again. The caller tells a person's archive from the miner's stale archive.
 */
export async function listArchivedLearningFeedLessonsForOwner(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	ownerUserId: string,
	limit = 200,
): Promise<CurrentLearningFeedLessonRow[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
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
				eq(memoryFacts.organizationId, orgId),
				lessonTopicStartsWith(db, topicPrefix),
				isNotNull(memoryFacts.archivedAt),
				sql`${memoryFacts.metadata} #>> '{learningFeed,ownerUserId}' = ${ownerUserId}`,
			),
		)
		.orderBy(desc(memoryFacts.updatedAt))
		.limit(limit);
}

/** Undo can retire only the caller's automatically mined lesson, never a person-authored rule. */
export async function listCorrectedAgentLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	ownerUserId: string,
	eventId: string,
) {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				isNull(memoryFacts.archivedAt),
				sql`${memoryFacts.metadata} #>> '{learningFeed,ownerUserId}' = ${ownerUserId}`,
				sql`CASE WHEN jsonb_typeof(${memoryFacts.metadata} #> '{learningFeed,autoConfirmed}') = 'boolean' THEN (${memoryFacts.metadata} #>> '{learningFeed,autoConfirmed}')::boolean END = true`,
				sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${memoryFacts.metadata} #> '{learningFeed,evidenceEventIds}') = 'array' THEN ${memoryFacts.metadata} #> '{learningFeed,evidenceEventIds}' ELSE '[]'::jsonb END) AS evidence WHERE evidence.value = ${eventId})`,
			),
		);
}

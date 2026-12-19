import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { prefixedColumns } from "../../utils/select";
import {
	type ApprovedLessonOptions,
	approvedLessonFilter,
	approvedLessonLimit,
	lessonTopicStartsWith,
} from "./agent-lesson-statements";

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
): Promise<CurrentLearningFeedLessonRow[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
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
					? sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "ownerUserId"])} = ${ownerUserId}`
					: undefined,
				lessonTopicStartsWith(db, topicPrefix),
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

function lessonComparisonColumns(db: DbQueryClient) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const json = (path: string[]) => {
		const value = jsonRead(db, memoryFacts.metadata, path, "json");
		return coreStore(db) === "postgres"
			? sql<string | null>`(${value})::text`
			: sql<string | null>`${value}`;
	};
	return {
		id: memoryFacts.id,
		content: memoryFacts.content,
		repo: sql<
			string | null
		>`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "scope", "repo"])}`.as(
			"comparison_repo",
		),
		evidence: json(["learningFeed", "evidence"]).as("comparison_evidence"),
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
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const rows = await db
		.select(lessonComparisonColumns(db))
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "ownerUserId"])} = ${ownerUserId}`,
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
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const rows = await db
		.select(lessonComparisonColumns(db))
		.from(memoryFacts)
		.where(approvedLessonFilter(db, orgId, topicPrefix, options))
		.orderBy(desc(memoryFacts.confidence), desc(memoryFacts.updatedAt))
		.limit(approvedLessonLimit(options.limit));
	return rows.map(lessonComparisonRow);
}

/**
 * Current (not archived, not invalidated) lessons under the prefix whose
 * `metadata.learningFeed.lastEventAt` is before `before`. The caller decides
 * which of them it may archive.
 */
export async function listStaleLearningFeedLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	before: string,
	limit = 200,
): Promise<StaleLearningFeedLessonRow[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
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
				sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "lastEventAt"])} < ${before}`,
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
	const memoryFacts = coreTable(db, d1MemoryFacts);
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
	const memoryFacts = coreTable(db, d1MemoryFacts);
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
				sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "ownerUserId"])} = ${ownerUserId}`,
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
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(
			coreStore(db) === "postgres"
				? memoryFacts
				: sql`${memoryFacts} INDEXED BY idx_memory_facts_org_source_id`,
		)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				isNull(memoryFacts.archivedAt),
				sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "ownerUserId"])} = ${ownerUserId}`,
				sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "autoConfirmed"], "boolean")} = ${booleanValue(db, true)}`,
				sql`EXISTS (SELECT 1 FROM ${coreStore(db) === "postgres" ? sql`jsonb_array_elements_text(CASE WHEN jsonb_typeof(${jsonRead(db, memoryFacts.metadata, ["learningFeed", "evidenceEventIds"], "json")}) = 'array' THEN ${jsonRead(db, memoryFacts.metadata, ["learningFeed", "evidenceEventIds"], "json")} ELSE '[]'::jsonb END)` : sql`json_each(${jsonRead(db, memoryFacts.metadata, ["learningFeed", "evidenceEventIds"])})`} AS evidence WHERE evidence.value = ${eventId})`,
			),
		);
}

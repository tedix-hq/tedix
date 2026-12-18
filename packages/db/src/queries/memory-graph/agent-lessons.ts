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

import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonRead,
	jsonWrite,
	jsonParameter,
	booleanValue,
	anyIds,
	byteOrderedText,
} from "../../core-store/dialect";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

import { filterConsolidatedEvidence } from "./consolidation-evidence";

import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	or,
	sql,
} from "drizzle-orm";
import {
	LessonEvidenceSchema,
	type LessonEvidence,
	type LessonEvidenceSource,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import { learningInteractionEvents as d1LearningInteractionEvents } from "../../schema/learning-feedback";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-graph";
import { prefixedColumns } from "../../utils/select";
import { batchNonEmpty } from "../../utils/batch";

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

function topicStartsWith(db: DbQueryClient, prefix: string) {
	const topicKey = byteOrderedText(db, coreTable(db, d1MemoryFacts).topicKey);
	const last = prefix.charCodeAt(prefix.length - 1);
	const end = prefix.slice(0, -1) + String.fromCharCode(last + 1);
	return and(gte(topicKey, prefix), lt(topicKey, end));
}

type ApprovedLessonOptions = {
	viewerUserId?: string | null;
	limit?: number;
	personalOnly?: boolean;
};

function approvedLessonLimit(limit?: number): number {
	const requested = limit ?? 200;
	return Number.isNaN(requested)
		? 200
		: Math.max(1, Math.min(500, Math.trunc(requested)));
}

function approvedLessonFilter(
	db: DbQueryClient,
	orgId: string,
	topicPrefix: string,
	options: ApprovedLessonOptions,
) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const owner = sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "ownerUserId"])}`;
	const orgWide = and(
		isNull(memoryFacts.tediId),
		or(
			sql`(${memoryFacts.visibility} <> 'private' OR ${memoryFacts.visibility} IS NULL)`,
			sql`${owner} IS NULL`,
		),
	);
	return and(
		eq(memoryFacts.organizationId, orgId),
		topicStartsWith(db, topicPrefix),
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
		// Literals, not bound values: SQLite may only plan the partial
		// idx_memory_facts_org_confirmed_lessons when the query states
		// its predicates itself.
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

export function buildApprovedAgentLessonsStatement(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	options: ApprovedLessonOptions = {},
) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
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

export async function filterApprovedAgentLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	rows: ApprovedAgentLessonRow[],
): Promise<ApprovedAgentLessonRow[]> {
	return filterEvidenceBackedLessons(db, tenantScope, rows);
}

export async function listApprovedAgentLessons(
	db: DbQueryClient,
	tenantScope: TenantScope,
	topicPrefix: string,
	options: ApprovedLessonOptions = {},
): Promise<ApprovedAgentLessonRow[]> {
	const rows = await buildApprovedAgentLessonsStatement(
		db,
		tenantScope,
		topicPrefix,
		options,
	);
	return filterEvidenceBackedLessons(db, tenantScope, rows);
}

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
				topicStartsWith(db, topicPrefix),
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
				topicStartsWith(db, topicPrefix),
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
				topicStartsWith(db, topicPrefix),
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
				topicStartsWith(db, topicPrefix),
				isNotNull(memoryFacts.archivedAt),
				sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "ownerUserId"])} = ${ownerUserId}`,
			),
		)
		.orderBy(desc(memoryFacts.updatedAt))
		.limit(limit);
}

/** Preserve peer edits and tenant ownership when replacing trigger metadata. */
export async function setAgentLessonTriggers(
	db: DbQueryClient,
	tenantScope: TenantScope,
	row: ApprovedAgentLessonRow,
	triggers: import("@tedix/api-contract/schemas/agent-session-lessons").LessonTriggers,
): Promise<boolean> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const feed = row.metadata?.learningFeed;
	const learningFeed =
		feed && typeof feed === "object" && !Array.isArray(feed) ? feed : {};
	const changed = await db
		.update(memoryFacts)
		.set({
			metadata: {
				...row.metadata,
				learningFeed: { ...learningFeed, triggers },
			},
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(memoryFacts.id, row.id),
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.content, row.content),
				sql`coalesce(${memoryFacts.metadata}, 'null') = ${jsonParameter(db, row.metadata)}`,
				eq(memoryFacts.status, "active"),
				eq(memoryFacts.reviewStatus, "confirmed"),
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
			),
		)
		.returning({ id: memoryFacts.id });
	return changed.length === 1;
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

/** Resolve decision ids within the tenant; quotes are copied from canonical sources. */
export async function decisionLessonEvidence(
	db: DbQueryClient,
	tenantScope: TenantScope,
	ids: string[],
): Promise<LessonEvidence> {
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const sources: LessonEvidenceSource[] = [];
	const unique = [...new Set(ids)];
	if (unique.length) {
		const rows = await db
			.select({
				id: sql`${learningInteractionEvents.id}`.mapWith(
					learningInteractionEvents.id,
				),
				metadata: sql`${learningInteractionEvents.metadata}`.mapWith(
					learningInteractionEvents.metadata,
				),
				eventKind: sql`${learningInteractionEvents.eventKind}`.mapWith(
					learningInteractionEvents.eventKind,
				),
			})
			// Larger ID batches otherwise choose an organization-only index search.
			.from(
				coreStore(db) === "postgres"
					? learningInteractionEvents
					: sql`${learningInteractionEvents} INDEXED BY sqlite_autoindex_learning_interaction_events_1`,
			)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, orgId),
					anyIds(db, learningInteractionEvents.id, unique),
				),
			);
		for (const row of rows) {
			const quote = row.metadata?.answer;
			if (typeof quote === "string" && quote.trim())
				sources.push({
					kind: ["edited", "manually_replaced"].includes(row.eventKind)
						? "correction"
						: "decision",
					id: row.id,
					quote: quote.replace(/\s+/g, " ").trim().slice(0, 280),
				});
		}
	}
	const live = await liveEvidenceSources(db, tenantScope, sources);
	const supported = sources.filter((s) =>
		live.get(`event:${s.id}`)?.includes(s.quote),
	);
	return {
		version: 1,
		sources: supported,
		supportCount: supported.length,
		...(supported.length === unique.length && supported.length > 0
			? {}
			: { redistillRequestedAt: new Date().toISOString() }),
		state:
			supported.length === unique.length && supported.length > 0
				? "live"
				: "held",
	};
}

/** A held lesson is the existing reflection workflow's re-distillation queue. */
function buildHoldLessonForRedistillationStatement(
	db: DbQueryClient,
	tenantScope: TenantScope,
	id: string,
	expectedMetadata?: Record<string, JsonValue> | null,
) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const now = new Date().toISOString();
	return db
		.update(memoryFacts)
		.set({
			updatedAt: now,
			metadata: jsonWrite(
				db,
				jsonWrite(
					db,
					memoryFacts.metadata,
					["learningFeed", "evidence", "state"],
					"held",
				),
				["learningFeed", "evidence", "redistillRequestedAt"],
				now,
			),
		})
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.id, id),
				expectedMetadata === undefined
					? undefined
					: sql`coalesce(${memoryFacts.metadata}, 'null') = ${jsonParameter(db, expectedMetadata)}`,
				or(
					sql`COALESCE(${jsonRead(db, memoryFacts.metadata, ["learningFeed", "evidence", "state"])}, '') != 'held'`,
					sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed", "evidence", "redistillRequestedAt"])} IS NULL`,
				),
			),
		);
}

function lessonRedistillationIsQueued(
	metadata: Record<string, JsonValue> | null | undefined,
): boolean {
	const feed = metadata?.learningFeed;
	if (!feed || typeof feed !== "object" || Array.isArray(feed)) return false;
	const evidence = feed.evidence;
	return (
		!!evidence &&
		typeof evidence === "object" &&
		!Array.isArray(evidence) &&
		evidence.state === "held" &&
		evidence.redistillRequestedAt != null
	);
}

export async function holdLessonForRedistillation(
	db: DbQueryClient,
	tenantScope: TenantScope,
	id: string,
	expectedMetadata?: Record<string, JsonValue> | null,
): Promise<void> {
	tenantScope = normalizeTenantScope(tenantScope);
	if (lessonRedistillationIsQueued(expectedMetadata)) return;
	await buildHoldLessonForRedistillationStatement(
		db,
		tenantScope,
		id,
		expectedMetadata,
	);
}

/** Resolve each source set with one tenant-fenced query. */
async function liveEvidenceSources(
	db: DbQueryClient,
	tenantScope: TenantScope,
	sources: LessonEvidenceSource[],
): Promise<Map<string, string>> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const learningInteractionEvents = coreTable(db, d1LearningInteractionEvents);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const live = new Map<string, string>();
	const factIds = [
		...new Set(sources.filter((s) => s.kind === "fact").map((s) => s.id)),
	];
	const eventIds = [
		...new Set(sources.filter((s) => s.kind !== "fact").map((s) => s.id)),
	];
	if (factIds.length) {
		const facts = await db
			.select({ id: memoryFacts.id, content: memoryFacts.content })
			.from(memoryFacts)
			.where(
				and(
					eq(memoryFacts.organizationId, orgId),
					anyIds(db, memoryFacts.id, factIds),
					isNull(memoryFacts.validTo),
					isNull(memoryFacts.archivedAt),
					inArray(memoryFacts.status, ["active", "probation"]),
					sql`COALESCE(${memoryFacts.reviewStatus}, 'pending') NOT IN ('rejected', 'superseded', 'disputed', 'stale', 'restricted')`,
					sql`NOT EXISTS (SELECT 1 FROM memory_edges e JOIN memory_facts f ON f.id = CASE WHEN e.source_fact_id = ${memoryFacts.id} THEN e.target_fact_id ELSE e.source_fact_id END
    WHERE (e.source_fact_id = ${memoryFacts.id} OR e.target_fact_id = ${memoryFacts.id}) AND e.relation_type IN ('contradicts', 'supersedes')
    AND f.organization_id = ${orgId} AND f.valid_to IS NULL AND f.archived_at IS NULL AND f.status = 'active'
    AND (e.relation_type = 'contradicts' OR e.target_fact_id = ${memoryFacts.id}))`,
				),
			);
		for (const f of facts)
			live.set(`fact:${f.id}`, f.content.replace(/\s+/g, " ").trim());
	}
	if (eventIds.length) {
		const events = await db
			.select({
				id: sql`${learningInteractionEvents.id}`.mapWith(
					learningInteractionEvents.id,
				),
				metadata: sql`${learningInteractionEvents.metadata}`.mapWith(
					learningInteractionEvents.metadata,
				),
			})
			.from(
				coreStore(db) === "postgres"
					? learningInteractionEvents
					: sql`${learningInteractionEvents} INDEXED BY sqlite_autoindex_learning_interaction_events_1`,
			)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, orgId),
					anyIds(db, learningInteractionEvents.id, eventIds),
					sql`${jsonRead(db, learningInteractionEvents.metadata, ["validTo"])} IS NULL`,
					sql`${jsonRead(db, learningInteractionEvents.metadata, ["supersededBy"])} IS NULL`,
					sql`NOT EXISTS (SELECT 1 FROM learning_interaction_events c WHERE c.organization_id = ${orgId}
    AND c.scope_kind = ${learningInteractionEvents.scopeKind} AND c.scope_id = ${learningInteractionEvents.scopeId}
    AND c.target_type = ${learningInteractionEvents.targetType} AND c.target_id = ${learningInteractionEvents.targetId}
    AND c.occurred_at > ${learningInteractionEvents.occurredAt}
    AND c.event_kind IN ('edited', 'manually_replaced')
    AND ${jsonRead(db, sql`c.metadata`, ["answer"])} ${coreStore(db) === "postgres" ? sql`IS DISTINCT FROM` : sql`IS NOT`} ${jsonRead(db, learningInteractionEvents.metadata, ["answer"])})`,
				),
			);
		for (const event of events) {
			const answer = event.metadata?.answer;
			if (typeof answer === "string")
				live.set(`event:${event.id}`, answer.replace(/\s+/g, " ").trim());
		}
	}
	return live;
}
function evidenceIsLive(
	evidence: LessonEvidence,
	live: ReadonlyMap<string, string>,
): boolean {
	return (
		evidence.state === "live" &&
		evidence.sources.length > 0 &&
		evidence.supportCount ===
			new Set(
				evidence.sources.map(
					(s) => `${s.kind === "fact" ? "fact" : "event"}:${s.id}`,
				),
			).size &&
		evidence.sources.every((s) =>
			live
				.get(`${s.kind === "fact" ? "fact" : "event"}:${s.id}`)
				?.includes(s.quote),
		)
	);
}
/** Authored lessons need no distillation proof; mined lessons fail closed. */
export async function filterEvidenceBackedLessons<
	T extends { id: string; metadata: Record<string, JsonValue> | null },
>(db: DbQueryClient, tenantScope: TenantScope, rows: T[]): Promise<T[]> {
	tenantScope = normalizeTenantScope(tenantScope);
	const parsedRows = rows
		.map((row) => {
			const feed = row.metadata?.learningFeed;
			return {
				row,
				feed:
					feed && typeof feed === "object" && !Array.isArray(feed)
						? feed
						: undefined,
			};
		})
		.map((r) => ({
			...r,
			parsed: LessonEvidenceSchema.safeParse(r.feed?.evidence),
		}));
	const sourceState = await liveEvidenceSources(
		db,
		tenantScope,
		parsedRows.flatMap((r) => (r.parsed.success ? r.parsed.data.sources : [])),
	);
	const live: T[] = [];
	const held: T[] = [];
	for (const { row, parsed } of parsedRows) {
		const feed = row.metadata?.learningFeed;
		if (
			!feed ||
			typeof feed !== "object" ||
			Array.isArray(feed) ||
			feed.authored === true
		) {
			live.push(row);
			continue;
		}
		if (
			!parsed.success &&
			feed.evidence === undefined &&
			feed.autoConfirmed !== true &&
			!Array.isArray(feed.evidenceEventIds)
		) {
			live.push(row);
			continue;
		}
		if (parsed.success && evidenceIsLive(parsed.data, sourceState))
			live.push(row);
		else if (!lessonRedistillationIsQueued(row.metadata)) held.push(row);
	}
	if (held.length) {
		await db.batch(
			batchNonEmpty(
				held.map((row) =>
					buildHoldLessonForRedistillationStatement(
						db,
						tenantScope,
						row.id,
						row.metadata,
					),
				),
			),
		);
	}
	return filterConsolidatedEvidence(db, tenantScope, live);
}

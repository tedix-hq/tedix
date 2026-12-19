import {
	LessonEvidenceSchema,
	type LessonEvidence,
	type LessonEvidenceSource,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { learningInteractionEvents as d1LearningInteractionEvents } from "../../schema/learning-feedback";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { batchNonEmpty } from "../../utils/batch";
import { filterConsolidatedEvidence } from "./consolidation-evidence";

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

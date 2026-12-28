import {
	LessonEvidenceSchema,
	type LessonEvidence,
	type LessonEvidenceSource,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { learningInteractionEvents } from "../../schema-pg/tables/evaluations";
import { memoryFacts } from "../../schema-pg/tables/memory";

import type { DbQueryClient } from "../../query-client";

import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";
import { batchNonEmpty } from "../../utils/batch";
import { filterConsolidatedEvidence } from "./consolidation-evidence";
import { notWaitingRule, stillReplaces } from "./recall-query";

/** Resolve decision ids within the tenant; quotes are copied from canonical sources. */
export async function decisionLessonEvidence(
	db: DbQueryClient,
	tenantScope: TenantScope,
	ids: string[],
): Promise<LessonEvidence> {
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
			.from(learningInteractionEvents)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, orgId),
					sql`${learningInteractionEvents.id} = ANY(${sql.param(unique)}::text[])`,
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
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const now = new Date().toISOString();
	return db
		.update(memoryFacts)
		.set({
			updatedAt: now,
			metadata: sql`coalesce(${memoryFacts.metadata}, '{}'::jsonb) || jsonb_build_object(
 'learningFeed', coalesce(${memoryFacts.metadata}->'learningFeed', '{}'::jsonb) || jsonb_build_object(
 'evidence', coalesce(${memoryFacts.metadata} #> '{learningFeed,evidence}', '{}'::jsonb) ||
 jsonb_build_object('state', 'held', 'redistillRequestedAt', ${now}::text)))`,
		})
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.id, id),
				expectedMetadata === undefined
					? undefined
					: sql`coalesce(${memoryFacts.metadata}, 'null') = ${JSON.stringify(expectedMetadata)}::text::jsonb`,
				or(
					sql`COALESCE(${memoryFacts.metadata} #>> '{learningFeed,evidence,state}', '') != 'held'`,
					sql`${memoryFacts.metadata} #>> '{learningFeed,evidence,redistillRequestedAt}' IS NULL`,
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
					sql`${memoryFacts.id} = ANY(${sql.param(factIds)}::text[])`,
					isNull(memoryFacts.validTo),
					isNull(memoryFacts.archivedAt),
					inArray(memoryFacts.status, ["active", "probation"]),
					sql`COALESCE(${memoryFacts.reviewStatus}, 'pending') NOT IN ('rejected', 'superseded', 'disputed', 'stale', 'restricted')`,
					notWaitingRule(),
					sql`NOT EXISTS (SELECT 1 FROM memory_edges e JOIN memory_facts f ON f.id = CASE WHEN e.source_fact_id = ${memoryFacts.id} THEN e.target_fact_id ELSE e.source_fact_id END
    WHERE (e.source_fact_id = ${memoryFacts.id} OR e.target_fact_id = ${memoryFacts.id}) AND e.relation_type IN ('contradicts', 'supersedes')
    AND f.organization_id = ${orgId} AND f.valid_to IS NULL AND f.archived_at IS NULL AND f.status = 'active'
    AND ((e.relation_type = 'contradicts' AND ${notWaitingRule(sql`f.review_status`, sql`f.topic_key`)})
    OR (e.relation_type = 'supersedes' AND e.target_fact_id = ${memoryFacts.id} AND ${stillReplaces(sql`f`)})))`,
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
			.from(learningInteractionEvents)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, orgId),
					sql`${learningInteractionEvents.id} = ANY(${sql.param(eventIds)}::text[])`,
					sql`${learningInteractionEvents.metadata} #>> '{validTo}' IS NULL`,
					sql`${learningInteractionEvents.metadata} #>> '{supersededBy}' IS NULL`,
					// Only a person's own answer in Tedix OS withdraws a shared one:
					// anything else could hide an approved team lesson.
					sql`NOT EXISTS (SELECT 1 FROM learning_interaction_events c WHERE c.organization_id = ${orgId}
    AND c.scope_kind = ${learningInteractionEvents.scopeKind} AND c.scope_id = ${learningInteractionEvents.scopeId}
    AND c.target_type = ${learningInteractionEvents.targetType} AND c.target_id = ${learningInteractionEvents.targetId}
    AND c.occurred_at > ${learningInteractionEvents.occurredAt}
    AND c.event_kind IN ('edited', 'manually_replaced')
    AND c.metadata #>> '{answer}' IS DISTINCT FROM ${learningInteractionEvents.metadata} #>> '{answer}'
    AND (${learningInteractionEvents.scopeKind} = 'personal'
    OR c.metadata @> '{"answeredInTedixOs":true,"serverObserved":true}'::jsonb))`,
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

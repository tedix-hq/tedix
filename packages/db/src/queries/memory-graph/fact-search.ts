import { coreTable } from "../../core-store/client";
import { coreStore, anyIds, sqliteIndexHint } from "../../core-store/dialect";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	and,
	asc,
	count,
	desc,
	eq,
	getColumns,
	gte,
	isNull,
	not,
	or,
	sql,
} from "drizzle-orm";
import type { MemoryFactType } from "@tedix/api-contract/constants/enums";
import type { DbClient } from "../../client";
import {
	type MemoryFact,
	memoryDomains as d1MemoryDomains,
	memoryFacts as d1MemoryFacts,
} from "../../schema/memory-facts";

export type FactType = MemoryFactType;

/** Largest page any caller reads; keeps every search a bounded index walk. */
const FACT_SEARCH_MAX_LIMIT = 500;

function boundedLimit(limit: number | undefined): number {
	return Math.max(1, Math.min(FACT_SEARCH_MAX_LIMIT, limit ?? 50));
}

export interface FactSearchParams extends TenantScope {
	tediId?: string;
	domainId?: string;
	factType?: MemoryFactType;
	minConfidence?: number;
	includeArchived?: boolean;
	includeInvalidated?: boolean;
	includeGraphAnchors?: boolean;
	limit?: number;
	offset?: number;
}

export function searchFacts(
	db: DbClient,
	params: FactSearchParams,
	projection: "ids",
): Promise<Pick<MemoryFact, "id">[]>;
export function searchFacts(
	db: DbClient,
	params: FactSearchParams,
): Promise<MemoryFact[]>;
export async function searchFacts(
	db: DbClient,
	params: FactSearchParams,
	projection?: "ids",
) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	params = { ...params, ...normalizeTenantScope(params) };
	const conditions = [eq(memoryFacts.organizationId, params.organizationId)];

	if (params.tediId) {
		conditions.push(eq(memoryFacts.tediId, params.tediId));
	}
	if (params.domainId) {
		conditions.push(eq(memoryFacts.domainId, params.domainId));
	}
	if (params.factType) {
		conditions.push(eq(memoryFacts.factType, params.factType));
	}
	if (params.minConfidence !== undefined) {
		conditions.push(gte(memoryFacts.confidence, params.minConfidence));
	}
	if (!params.includeArchived) {
		conditions.push(isNull(memoryFacts.archivedAt));
	}
	// By default, exclude invalidated facts (validTo IS NOT NULL)
	if (!params.includeInvalidated) {
		conditions.push(sql`${memoryFacts.validTo} IS NULL`);
	}
	if (!params.includeGraphAnchors) {
		conditions.push(
			not(eq(memoryFacts.memoryScope, "graph"))!,
			not(eq(memoryFacts.usePolicy, "do_not_inject_automatically"))!,
		);
	}

	const select =
		projection === "ids" ? db.select({ id: memoryFacts.id }) : db.select();
	return select
		.from(memoryFacts)
		.where(and(...conditions))
		.orderBy(
			desc(memoryFacts.confidence),
			sql`${memoryFacts.lastAccessedAt} DESC NULLS LAST`,
			sql`${memoryFacts.createdAt} DESC NULLS LAST`,
		)
		.limit(boundedLimit(params.limit))
		.offset(params.offset ?? 0);
}

export interface BoundedFactCount {
	count: number;
	/** True when more facts match than `cap`. */
	capped: boolean;
}

interface CurrentFactFilters {
	tediId?: string;
	domainId?: string;
	includeGraphAnchors?: boolean;
}

function currentFactConditions(
	memoryFacts: typeof d1MemoryFacts,
	filters: CurrentFactFilters,
) {
	const conditions = [isNull(memoryFacts.validTo)];
	if (filters.tediId) conditions.push(eq(memoryFacts.tediId, filters.tediId));
	if (filters.domainId)
		conditions.push(eq(memoryFacts.domainId, filters.domainId));
	if (!filters.includeGraphAnchors) {
		conditions.push(
			not(eq(memoryFacts.memoryScope, "graph"))!,
			not(eq(memoryFacts.usePolicy, "do_not_inject_automatically"))!,
		);
	}
	return conditions;
}

/**
 * Count at most `cap + 1` matching non-archived facts. Search totals include
 * all non-archived facts; callers passing `currentFacts` use the same filters
 * as getActiveFacts.
 */
export async function countActiveFactsUpTo(
	db: DbClient,
	tenantScope: TenantScope,
	cap: number,
	currentFacts?: CurrentFactFilters,
): Promise<BoundedFactCount> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.archivedAt),
	];
	if (currentFacts)
		conditions.push(...currentFactConditions(memoryFacts, currentFacts));
	const live = db
		.select({ one: sql<number>`1`.as("one") })
		.from(memoryFacts)
		.where(and(...conditions))
		.limit(cap + 1)
		.as("live_facts");
	const [row] = await db.select({ value: count() }).from(live).limit(1);
	const value = row?.value ?? 0;
	return { count: Math.min(value, cap), capped: value > cap };
}

/**
 * List up to `limit` current core facts of one domain, least recently
 * accessed first (falling back to creation time). Promotion uses this to
 * enforce the per-domain core cap; a confidence-ordered search would let
 * higher-confidence active facts crowd core facts out of the page.
 */
export async function listCoreFactsByDomainOldestFirst(
	db: DbClient,
	tenantScope: TenantScope,
	domainId: string,
	limit: number,
): Promise<MemoryFact[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.priority, "core"),
				isNull(memoryFacts.archivedAt),
				// Unary plus keeps the planner on idx_memory_facts_priority_rank,
				// which reads only the organization's core facts. The domain and
				// live-fact indexes would read every live fact of a busy domain
				// or organization and sort it.
				sql`${sqliteIndexHint(db, memoryFacts.domainId)} = ${domainId}`,
				sql`${sqliteIndexHint(db, memoryFacts.validTo)} IS NULL`,
				not(eq(memoryFacts.memoryScope, "graph"))!,
				not(eq(memoryFacts.usePolicy, "do_not_inject_automatically"))!,
			),
		)
		.orderBy(
			sql`coalesce(${memoryFacts.lastAccessedAt}, ${memoryFacts.createdAt}) ASC NULLS FIRST`,
			asc(memoryFacts.id),
		)
		.limit(boundedLimit(limit));
}

/**
 * Hard-delete all facts whose source matches `skill://runs/{runId}`. Used
 * by `skills.revokeSkillRun` to cascade-clean memory state when a workflow
 * run is revoked. Org-scoped to prevent cross-tenant deletion.
 *
 * Edges (memory_edges) cascade automatically via the schema FK
 * `onDelete: "cascade"` on both source_fact_id and target_fact_id.
 *
 * Returns the number of fact rows deleted.
 *
 * Note: external semantic projections for these facts become orphans (lookups
 * still join back to D1 and miss, so they don't surface). Vector cleanup
 * is best-effort and deferred to a periodic reindex.
 */
export async function deleteFactsByRunId(
	db: DbClient,
	tenantScope: TenantScope,
	runId: string,
): Promise<number> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const source = `skill://runs/${runId}`;
	const result = await db
		.delete(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.source, source),
			),
		)
		.returning({ id: memoryFacts.id });
	return result.length;
}

/**
 * The live private facts of the given tedis, newest first. With `terms`, only
 * facts whose content or summary contains at least one of them (case
 * insensitive), so a search reaches every fact of the tedi, not a top slice.
 */
export async function listPrivateFactsOfTedis(
	db: DbClient,
	params: TenantScope & {
		tediIds: readonly string[];
		terms?: readonly string[];
		limit: number;
	},
): Promise<MemoryFact[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const position = coreStore(db) === "postgres" ? sql`strpos` : sql`instr`;
	if (params.tediIds.length === 0) return [];
	const { organizationId } = normalizeTenantScope(params);
	const conditions = [
		eq(memoryFacts.organizationId, organizationId),
		// A person's selected tedis, capped at 20.
		anyIds(db, memoryFacts.tediId, params.tediIds.slice(0, 20)),
		eq(memoryFacts.visibility, "private"),
		isNull(memoryFacts.archivedAt),
		isNull(memoryFacts.validTo),
		sql`coalesce(${memoryFacts.memoryScope}, '') <> 'graph'`,
		sql`coalesce(${memoryFacts.usePolicy}, '') <> 'do_not_inject_automatically'`,
	];
	const terms = (params.terms ?? []).filter((term) => term.length > 0);
	if (terms.length > 0)
		conditions.push(
			or(
				...terms.flatMap((term) => [
					sql`${position}(lower(${memoryFacts.content}), lower(${term})) > 0`,
					sql`${position}(lower(coalesce(${memoryFacts.summary}, '')), lower(${term})) > 0`,
				]),
			)!,
		);
	return db
		.select()
		.from(memoryFacts)
		.where(and(...conditions))
		.orderBy(desc(memoryFacts.updatedAt), desc(memoryFacts.id))
		.limit(boundedLimit(params.limit));
}

// ============================================================================
// Edges
// ============================================================================

export interface VisibilityAwareSearchParams extends FactSearchParams {
	/** When set, applies visibility rules: private (own) + shared + org */
	visibilityTediId?: string;
}

export async function searchFactsWithVisibility(
	db: DbClient,
	params: VisibilityAwareSearchParams,
): Promise<MemoryFact[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	params = { ...params, ...normalizeTenantScope(params) };
	const conditions = [eq(memoryFacts.organizationId, params.organizationId)];

	if (params.visibilityTediId) {
		// Tedi sees: org facts + shared facts + own private facts
		conditions.push(
			or(
				eq(memoryFacts.visibility, "org"),
				eq(memoryFacts.visibility, "shared"),
				and(
					eq(memoryFacts.visibility, "private"),
					eq(memoryFacts.tediId, params.visibilityTediId),
				),
			)!,
		);
	} else {
		// No tedi identity: least-privileged read — org + shared only, never
		// any tedi's private facts. Mirrors isMemorySearchFactEligible in
		// apps/api's tenant visibility rules.
		conditions.push(
			or(
				eq(memoryFacts.visibility, "org"),
				eq(memoryFacts.visibility, "shared"),
			)!,
		);
	}

	if (params.domainId) {
		conditions.push(eq(memoryFacts.domainId, params.domainId));
	}
	if (params.factType) {
		conditions.push(eq(memoryFacts.factType, params.factType));
	}
	if (params.minConfidence !== undefined) {
		conditions.push(gte(memoryFacts.confidence, params.minConfidence));
	}
	if (!params.includeArchived) {
		conditions.push(isNull(memoryFacts.archivedAt));
	}
	if (!params.includeInvalidated) {
		conditions.push(sql`${memoryFacts.validTo} IS NULL`);
	}
	if (!params.includeGraphAnchors) {
		conditions.push(
			not(eq(memoryFacts.memoryScope, "graph"))!,
			not(eq(memoryFacts.usePolicy, "do_not_inject_automatically"))!,
		);
	}

	return db
		.select()
		.from(memoryFacts)
		.where(and(...conditions))
		.orderBy(
			desc(memoryFacts.confidence),
			sql`${memoryFacts.lastAccessedAt} DESC NULLS LAST`,
			sql`${memoryFacts.createdAt} DESC NULLS LAST`,
		)
		.limit(boundedLimit(params.limit))
		.offset(params.offset ?? 0);
}

/**
 * Content of the organization's confirmed, active, org-visible facts, for
 * request-ledger lesson novelty. It reads only the partial
 * idx_memory_facts_org_confirmed_lessons range, so its predicates are stated
 * as literals. The general visibility search sorted every org fact (about
 * 28k rows, 1-3 s on a busy D1) to return 200 and then dropped the
 * unconfirmed ones; on 23 Nov 2026 that read stalled main D1 every few
 * minutes.
 */
export async function listConfirmedOrgFactContents(
	db: DbClient,
	tenantScope: TenantScope,
	limit = 200,
): Promise<string[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const rows = await db
		.select({ content: memoryFacts.content })
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				sql`${memoryFacts.reviewStatus} = 'confirmed'`,
				sql`${memoryFacts.status} = 'active'`,
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
				or(
					eq(memoryFacts.visibility, "org"),
					eq(memoryFacts.visibility, "shared"),
				),
				not(eq(memoryFacts.memoryScope, "graph")),
				not(eq(memoryFacts.usePolicy, "do_not_inject_automatically")),
			),
		)
		.limit(boundedLimit(limit));
	return rows.map((row) => row.content);
}

// ============================================================================
// Tedi Expertise
// ============================================================================

export async function getActiveFacts(
	db: DbClient,
	tenantScope: TenantScope,
	options?: CurrentFactFilters & { limit?: number },
) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const memoryDomains = coreTable(db, d1MemoryDomains);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.archivedAt),
		...currentFactConditions(memoryFacts, options ?? {}),
	];

	// D1 collapses duplicate column names. Select only the two domain fields we need.
	return db
		.select({
			...getColumns(memoryFacts),
			domainName: memoryDomains.name,
			domainDescription: memoryDomains.description,
		})
		.from(memoryFacts)
		.leftJoin(
			memoryDomains,
			and(
				eq(memoryFacts.domainId, memoryDomains.id),
				eq(memoryFacts.organizationId, memoryDomains.organizationId),
			),
		)
		.where(and(...conditions))
		.limit(boundedLimit(options?.limit));
}

// ============================================================================
// Platform Knowledge (top facts for tedi container injection)
// ============================================================================

/**
 * Fetch the top N core/active facts for an org, ordered by priority (core first)
 * then confidence descending. Used to populate tediConfig.platformKnowledge
 * which gets written into the container as memory/platform-knowledge.md.
 */

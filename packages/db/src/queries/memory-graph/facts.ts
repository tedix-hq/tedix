import { memoryFacts } from "../../schema-pg/tables/memory";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

import { refreshConsolidatedForFact } from "./consolidation";
import { filterConsolidatedEvidence } from "./consolidation-evidence";

import type {
	MemoryFactType,
	MemoryFeedbackSignal,
} from "@tedix/api-contract/constants/enums";
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	isNull,
	notExists,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonParameter } from "../../core-store/pg-sql";

import { OrganizationMemoryRevisionError } from "./fact-review";
import { lessonPredicate, teamRuleDecisions } from "./rules";
import type {
	FactVisibility,
	MemoryScope,
} from "../../schema/memory-fact-policy";
import { type MemoryFact, type NewMemoryFact } from "../../schema/memory-facts";
import { batchNonEmpty } from "../../utils/batch";
import {
	recordOwnerInstructionEdges,
	recordOwnerInstructionEdgesForFacts,
} from "../decision-graph-writers/owner-instructions";
import {
	assertBulkFactAdmission,
	type BulkFactAdmissionOptions,
} from "./bulk-fact-admission";
import {
	FactChangeBudgetExceeded,
	type FactChangeRecorder,
} from "./fact-change-recorder";
import { type FactReader, factIdOpenTo, factOpenTo } from "./readable-by";
import { notLearnedInChat, notWaitingRule, wasRuleInUse } from "./recall-query";

export type FactType = MemoryFactType;

export async function findFactBySourceHash(
	db: DbClient,
	tenantScope: TenantScope,
	sourceHash: string,
	ownership?: {
		tediId: string | null;
		memoryScope: MemoryScope;
		visibility: FactVisibility;
		/** One chat's own fact is never the copy another chat finds. */
		sourceSessionId?: string | null;
	},
): Promise<MemoryFact | undefined> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	// Seek the hash through idx_memory_facts_org_source_hash. The unary plus
	// keeps `archived_at` and the ordering away from the live-fact index, which
	// offers both and would walk every live fact of the organization again.
	// The ordering names the fact that walk reached first, so the same one of
	// several facts with one hash is returned as before.
	const [fact] = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.sourceHash, sourceHash),
				ownership &&
					and(
						ownership.tediId === null
							? isNull(memoryFacts.tediId)
							: eq(memoryFacts.tediId, ownership.tediId),
						eq(memoryFacts.memoryScope, ownership.memoryScope),
						eq(memoryFacts.visibility, ownership.visibility),
						ownership.visibility === "workspace"
							? eq(memoryFacts.sourceSessionId, ownership.sourceSessionId ?? "")
							: undefined,
					),
				isNull(memoryFacts.archivedAt),
			),
		)
		.orderBy(
			sql`${memoryFacts.validTo} ASC NULLS FIRST`,
			asc(memoryFacts.confidence),
			sql`${memoryFacts.lastAccessedAt} ASC NULLS FIRST`,
			asc(memoryFacts.createdAt),
			asc(memoryFacts.id),
		)
		.limit(1);
	return fact;
}

export async function findCurrentFactsByTopicKey(
	db: DbClient,
	tenantScope: TenantScope,
	topicKey: string,
	/** `tediId` keeps only facts that tedi owns; null keeps facts without one. */
	options?: {
		memoryScope?: MemoryScope;
		tediId?: string | null;
		/** Leaves out rules no one approved, which memory search never returns. */
		withoutWaitingRules?: boolean;
	},
): Promise<MemoryFact[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [
		eq(memoryFacts.organizationId, orgId),
		eq(memoryFacts.topicKey, topicKey),
		notLearnedInChat(),
		isNull(memoryFacts.archivedAt),
		isNull(memoryFacts.validTo),
	];
	if (options?.withoutWaitingRules) conditions.push(notWaitingRule());
	if (options?.memoryScope) {
		conditions.push(eq(memoryFacts.memoryScope, options.memoryScope));
	}
	if (options?.tediId !== undefined) {
		conditions.push(
			options.tediId === null
				? isNull(memoryFacts.tediId)
				: eq(memoryFacts.tediId, options.tediId),
		);
	}
	return db
		.select()
		.from(memoryFacts)
		.where(and(...conditions))
		.orderBy(desc(memoryFacts.createdAt));
}

export async function createFact(
	db: DbClient,
	fact: NewMemoryFact & TenantScope,
	recordChange?: FactChangeRecorder,
): Promise<MemoryFact> {
	const scope = normalizeTenantScope(fact);
	fact = { ...fact, ...scope };
	if (
		recordChange?.reserve &&
		(await recordChange.reserve(scope.organizationId, 1)) === 0
	) {
		throw new FactChangeBudgetExceeded(scope.organizationId);
	}
	const [created] = await db.insert(memoryFacts).values(fact).returning();
	if (!created) throw new Error(`Failed to create fact: ${fact.id}`);
	await recordOwnerInstructionEdges(db, created);
	await recordChange?.(created);
	return created;
}

/**
 * Inserts a batch under the bulk admission ceiling. Bulk paths with their
 * own insert logic must call the same guard before writing.
 */
export async function createFacts(
	db: DbClient,
	tenantScope: TenantScope,
	facts: NewMemoryFact[],
	options?: BulkFactAdmissionOptions,
): Promise<MemoryFact[]> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	assertBulkFactAdmission(facts.length, options);
	if (facts.some((fact) => fact.organizationId !== organizationId)) {
		throw new Error("Memory facts must belong to the tenant scope");
	}
	if (facts.length === 0) return [];
	const created = await db.insert(memoryFacts).values(facts).returning();
	if (created.length !== facts.length) {
		throw new Error(
			`Failed to create facts: expected ${facts.length}, inserted ${created.length}`,
		);
	}
	await recordOwnerInstructionEdgesForFacts(db, organizationId, created);
	return created;
}

export async function getFactById(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
	/** Who is asking, when the answer or a write is theirs. */
	reader?: FactReader,
): Promise<MemoryFact | undefined> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	return db.query.memoryFacts.findFirst({
		where: {
			id: factId,
			organizationId,
			RAW: (fact) =>
				reader
					? factIdOpenTo(fact.id, reader)
					: notLearnedInChat(fact.visibility),
		},
	});
}

export async function getFactsByIds(
	db: DbClient,
	tenantScope: TenantScope,
	factIds: string[],
	options?: { includeGraphAnchors?: boolean; reader?: FactReader },
): Promise<MemoryFact[]> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (factIds.length === 0) return [];
	const facts = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				sql`${memoryFacts.id} = ANY(${sql.param(factIds)}::text[])`,
				options?.reader ? factOpenTo(options.reader) : notLearnedInChat(),
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
				options?.includeGraphAnchors
					? undefined
					: sql`${memoryFacts.memoryScope} IS DISTINCT FROM 'graph' AND ${memoryFacts.usePolicy} IS DISTINCT FROM 'do_not_inject_automatically' AND ${notWaitingRule()}`,
			),
		);
	if (options?.includeGraphAnchors) return facts;
	return filterConsolidatedEvidence(db, tenantScope, facts, false);
}

/**
 * A fact as its caller read it. A write that takes one skips the fact when a
 * person reviewed or archived it since.
 */
export type UnreviewedFact = {
	reviewStatus: string | null;
	metadata?: MemoryFact["metadata"];
};

export function stillUnreviewed(read: UnreviewedFact): SQL {
	return and(
		isNull(memoryFacts.archivedAt),
		sql`${memoryFacts.reviewStatus} IS NOT DISTINCT FROM ${read.reviewStatus}`,
		sql`${memoryFacts.metadata} #> '{memoryLifecycle,lastReview}' IS NULL`,
	)!;
}

/** Closes a fact and adds why to the metadata it has when this is written. */
function supersededFields(reason: string, now: string) {
	return {
		validTo: now,
		updatedAt: now,
		reviewStatus: "superseded" as const,
		metadata: sql`coalesce(${memoryFacts.metadata}, '{}'::jsonb) || jsonb_build_object('invalidationReason', ${reason}::text, 'onlyWaited', coalesce(${memoryFacts.reviewStatus} = 'pending', false) AND NOT ${wasRuleInUse(memoryFacts.metadata)})`,
	};
}

/**
 * Close a fact nothing takes the place of, unless a person reviewed or archived
 * it since it was read. A change proposed meanwhile stays on its record.
 */
export async function closeUnreviewedFact(
	db: DbClient,
	tenantScope: TenantScope,
	read: UnreviewedFact & { id: string },
	reason: string,
	recordChange: FactChangeRecorder,
): Promise<boolean> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (
		recordChange.reserve &&
		(await recordChange.reserve(organizationId, 1)) === 0
	)
		return false;
	const [closed] = await db
		.update(memoryFacts)
		.set(supersededFields(reason, new Date().toISOString()))
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, read.id),
				isNull(memoryFacts.validTo),
				stillUnreviewed(read),
			),
		)
		.returning();
	if (!closed) return false;
	await refreshConsolidatedForFact(db, tenantScope, closed.id);
	await recordChange(closed);
	return true;
}

/** Current facts with these words that wait and no one reviewed or reworded. */
export async function listWaitingCopies(
	db: DbClient,
	tenantScope: TenantScope,
	fact: { sourceHash: string; content: string },
): Promise<MemoryFact[]> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	return db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.sourceHash, fact.sourceHash),
				sql`lower(${memoryFacts.content}) = lower(${fact.content}::text)`,
				isNull(memoryFacts.validTo),
				stillUnreviewed({ reviewStatus: "pending" }),
			),
		)
		.orderBy(asc(memoryFacts.id));
}

/**
 * Publish a fact in place of others in one step, or not at all: null when a
 * person reviewed or archived any of them since they were read, or when what
 * was decided on the team's rules is no longer `decisions`
 * (`readTeamRuleDecisions`; null for a personal lesson). Also null when
 * another current fact already says the same, or when the topic holds a current
 * fact that is not in `seen`, the ids its caller read: of two overlapping runs
 * only the first saves, however each words it. One that waits does not stop a
 * fact that is put to use.
 */
export async function replaceUnreviewedFacts(
	db: DbClient,
	tenantScope: TenantScope,
	fact: NewMemoryFact & { sourceHash: string; topicKey: string },
	replaced: Array<UnreviewedFact & { id: string }>,
	seen: string[],
	decisions: string | null,
	reason: string,
	recordCreate?: FactChangeRecorder,
	recordInvalidate?: FactChangeRecorder,
): Promise<MemoryFact | null> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	fact = { ...fact, organizationId };
	const old = [...new Map(replaced.map((row) => [row.id, row])).values()];
	const changes = old.length + 1;
	if (
		recordCreate?.reserve &&
		(await recordCreate.reserve(organizationId, changes)) < changes
	)
		throw new FactChangeBudgetExceeded(organizationId);
	const inOrganization = eq(memoryFacts.organizationId, organizationId);
	const untouched = and(
		inOrganization,
		isNull(memoryFacts.validTo),
		or(
			sql`false`,
			...old.map((row) =>
				and(eq(memoryFacts.id, row.id), stillUnreviewed(row)),
			),
		),
	);
	const sameDecisions =
		decisions === null
			? sql`true`
			: sql`(${teamRuleDecisions(db, tenantScope)}) = ${decisions}`;
	const columns = getColumns(memoryFacts);
	const values = Object.fromEntries(
		Object.entries(fact)
			.filter(([, value]) => value !== undefined)
			.map(([key, value]) => {
				const column = columns[key as keyof typeof columns];
				return [
					key,
					(key === "metadata" && value !== null
						? jsonParameter(value)
						: sql`${value}::${sql.raw(column.getSQLType())}`
					).as(column.name),
				];
			}),
	);
	const now = new Date().toISOString();
	const count = (where: SQL | undefined) =>
		sql`(${db
			.select({ n: sql`count(*)`.as("n") })
			.from(memoryFacts)
			.where(where)})`;
	const oldIds = old.map((row) => row.id);
	const otherCurrent = (except: string[], where: SQL | undefined) =>
		db
			.select({ id: memoryFacts.id })
			.from(memoryFacts)
			.where(
				and(
					inOrganization,
					where,
					isNull(memoryFacts.archivedAt),
					isNull(memoryFacts.validTo),
					sql`${memoryFacts.id} <> ALL(${sql.param(except)}::text[])`,
					fact.reviewStatus === "pending"
						? undefined
						: sql`${memoryFacts.reviewStatus} IS DISTINCT FROM 'pending'`,
				),
			);
	const saidAlready = otherCurrent(
		oldIds,
		and(
			eq(memoryFacts.sourceHash, fact.sourceHash),
			// A reworded fact keeps the hash of its first words.
			sql`lower(${memoryFacts.content}) = lower(${fact.content}::text)`,
		),
	);
	const savedMeanwhile = otherCurrent(
		[...oldIds, ...seen],
		eq(memoryFacts.topicKey, fact.topicKey),
	);
	const mayPublish = sql`${sameDecisions} AND ${notExists(saidAlready)} AND ${notExists(savedMeanwhile)}`;
	// A lesson names its topic, so runs with the same words share this lock too.
	const lockKey = JSON.stringify([
		"memory-fact-topic",
		organizationId,
		fact.topicKey,
	]);
	// The row locks make a concurrent review wait for the whole batch, or make
	// the batch see it.
	const lockQuery = db
		.select({ id: memoryFacts.id })
		.from(memoryFacts)
		.where(
			decisions === null
				? untouched
				: or(untouched, lessonPredicate(db, tenantScope, null)),
		)
		.orderBy(asc(memoryFacts.id));
	const lock = (
		lockQuery as typeof lockQuery & {
			for(strength: "update"): typeof lockQuery;
		}
	).for("update");
	const [, , closed, inserted] = await db.batch([
		// A statement of its own: the next ones then see what another run saved.
		db
			.select({
				lock: sql`pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.as(
					"fact_lock",
				),
			})
			.from(sql`(SELECT 1) AS fact_lock_scope`),
		lock,
		db
			.update(memoryFacts)
			.set(supersededFields(reason, now))
			.where(
				and(
					untouched,
					sql`${count(untouched)} = ${old.length} AND ${mayPublish}`,
				),
			)
			.returning(),
		db
			.insert(memoryFacts)
			.select(
				db
					.select(values as never)
					.from(sql`(SELECT 1) AS one`)
					.where(
						sql`${count(
							and(
								eq(memoryFacts.organizationId, organizationId),
								sql`${memoryFacts.id} = ANY(${sql.param(oldIds)}::text[])`,
								eq(memoryFacts.validTo, now),
								sql`${memoryFacts.metadata} ->> 'invalidationReason' = ${reason}`,
							),
						)} = ${old.length} AND ${old.length ? sql`true` : mayPublish}`,
					) as never,
			)
			.returning(),
	]);
	const [created] = inserted as MemoryFact[];
	if (!created) return null;
	await recordOwnerInstructionEdges(db, created);
	try {
		await recordCreate?.(created);
	} catch (error) {
		// Someone reviewed the fact as soon as it was saved. Their entry already
		// starts its history with the saved words, and their decision stands.
		if (
			!(error instanceof OrganizationMemoryRevisionError) ||
			error.code !== "CONFLICT"
		)
			throw error;
	}
	for (const row of closed as MemoryFact[]) {
		await refreshConsolidatedForFact(db, tenantScope, row.id);
		await recordInvalidate?.(row);
	}
	return created;
}

export async function updateFact(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
	updates: Partial<NewMemoryFact>,
	recordChange?: FactChangeRecorder,
	unreviewedSince?: UnreviewedFact,
): Promise<boolean> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (
		updates.organizationId !== undefined &&
		updates.organizationId !== organizationId
	) {
		throw new Error("Memory fact organization cannot change");
	}
	if (
		recordChange?.reserve &&
		(await recordChange.reserve(organizationId, 1)) === 0
	) {
		return false;
	}
	const mutation = db
		.update(memoryFacts)
		.set({ ...updates, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, factId),
				unreviewedSince && stillUnreviewed(unreviewedSince),
				// Metadata is written whole: a change proposed meanwhile must stay.
				unreviewedSince?.metadata !== undefined &&
					updates.metadata !== undefined
					? sql`${memoryFacts.metadata} IS NOT DISTINCT FROM ${unreviewedSince.metadata === null ? sql`NULL::jsonb` : jsonParameter(unreviewedSince.metadata)}`
					: undefined,
			),
		);
	const reportsChange =
		recordChange !== undefined || unreviewedSince !== undefined;
	const changed = reportsChange
		? await mutation.returning()
		: (await mutation, []);
	if (
		updates.content !== undefined ||
		updates.validTo !== undefined ||
		updates.archivedAt !== undefined ||
		updates.reviewStatus !== undefined ||
		updates.metadata !== undefined ||
		updates.visibility !== undefined ||
		updates.tediId !== undefined ||
		updates.memoryScope !== undefined ||
		updates.topicKey !== undefined ||
		updates.status !== undefined
	) {
		const fact = await getFactById(db, tenantScope, factId);
		if (fact) {
			await recordOwnerInstructionEdges(db, fact);
			await refreshConsolidatedForFact(db, tenantScope, factId);
		}
	}
	for (const fact of changed) await recordChange?.(fact);
	return reportsChange ? changed.length > 0 : true;
}

export async function recordFactAccess(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
): Promise<void> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	await db
		.update(memoryFacts)
		.set({
			lastAccessedAt: new Date().toISOString(),
			accessCount: sql`${memoryFacts.accessCount} + 1`,
		})
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, factId),
			),
		);
}

/**
 * Record that a fact has been verified (re-confirmed as still true).
 * Distinct from access — verification means the content was confirmed, not just retrieved.
 */
export async function recordFactVerification(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
	boostFactor: number = 1.1,
): Promise<void> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	await db
		.update(memoryFacts)
		.set({
			lastVerifiedAt: new Date().toISOString(),
			confidence: sql`LEAST(1.0, ${memoryFacts.confidence} * ${boostFactor})`,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, factId),
			),
		);
}

/**
 * Record usage feedback for retrieved facts.
 * Adjusts usageCount and confidence based on signal type.
 */
export async function recordFactUsage(
	db: DbClient,
	tenantScope: TenantScope,
	factIds: string[],
	signal: MemoryFeedbackSignal,
): Promise<number> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (factIds.length === 0) return 0;

	// "not_used" means retrieved but not used — no DB mutation needed
	if (signal === "not_used") return factIds.length;

	const now = new Date().toISOString();
	// Repeated IDs retain the former batch's repeated reinforcement/penalty.
	const counts = new Map<string, number>();
	for (const id of factIds) counts.set(id, (counts.get(id) ?? 0) + 1);
	const groups = new Map<number, string[]>();
	for (const [id, count] of counts) {
		const ids = groups.get(count) ?? [];
		ids.push(id);
		groups.set(count, ids);
	}
	const factor = { used: 1.02, outdated: 0.9, wrong: 0.85, failed: 0.95 }[
		signal
	];
	const clamp = signal === "used" ? sql`LEAST` : sql`GREATEST`;
	const queries = [...groups].map(([count, ids]) =>
		db
			.update(memoryFacts)
			.set({
				usageCount:
					signal === "used"
						? sql`${memoryFacts.usageCount} + ${count}`
						: undefined,
				confidence: sql`${clamp}(${signal === "used" ? 1.0 : 0.1}, ${memoryFacts.confidence} * ${factor ** count})`,
				updatedAt: now,
			})
			.where(
				and(
					eq(memoryFacts.organizationId, organizationId),
					sql`${memoryFacts.id} = ANY(${sql.param(ids)}::text[])`,
				),
			),
	);
	await db.batch(batchNonEmpty(queries));
	return factIds.length;
}

import { and, eq, sql } from "drizzle-orm";
import type { MemoryConsolidation } from "@tedix/api-contract/schemas/memory-observations";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	memoryFacts as d1MemoryFacts,
	type MemoryFact,
	type NewMemoryFact,
} from "../../schema/memory-facts";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	consolidationDigest,
	consolidationStatement,
	normalizeEvidenceText,
	readConsolidation,
} from "./consolidation-format";
import type { ConsolidationTarget } from "./consolidation-sources";

export async function consolidationHeadId(
	orgId: string,
	target: ConsolidationTarget,
	kind: MemoryConsolidation["kind"],
) {
	return `memory-${kind}:${await consolidationDigest([orgId, target.entityKey, kind === "observation" ? target.topicKey : null, target.tediId, target.visibility, target.memoryScope])}`;
}
export async function readConsolidationHead(
	db: DbQueryClient,
	tenantScope: TenantScope,
	id: string,
) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const [row] = await db
		.select()
		.from(memoryFacts)
		.where(and(eq(memoryFacts.organizationId, orgId), eq(memoryFacts.id, id)));
	return row;
}

export async function persistConsolidationHead(
	db: DbQueryClient,
	tenantScope: TenantScope,
	target: ConsolidationTarget,
	kind: MemoryConsolidation["kind"],
	sources: MemoryFact[],
	options: {
		disputed?: boolean;
		observationIds?: string[];
		changedSourceIds?: string[];
	} = {},
): Promise<MemoryFact | undefined> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const id = await consolidationHeadId(orgId, target, kind);
	const old = await readConsolidationHead(db, tenantScope, id);
	const previous = old && readConsolidation(old);
	if (!old && !sources.length) return undefined;
	if (old?.archivedAt || old?.validTo) return old;
	const state = !sources.length
		? "retracted"
		: options.disputed
			? "disputed"
			: "live";
	const text = sources.length
		? consolidationStatement(sources, !!options.disputed)
		: "No supported claims remain.";
	const citations = sources.map((fact) => ({
		kind: "fact" as const,
		id: fact.id,
		quote: normalizeEvidenceText(fact.content).slice(0, 280),
	}));
	const fingerprint = await consolidationDigest([
		state,
		text,
		sources.map((fact) => [fact.id, fact.content, fact.confidence]),
		options.observationIds ?? [],
	]);
	if (previous?.fingerprint === fingerprint && previous.state === state)
		return old;
	const now = new Date().toISOString();
	const removed =
		previous?.evidence.sources
			.map((s) => s.id)
			.filter((id) => !sources.some((s) => s.id === id)) ?? [];
	const seen = sources
		.flatMap((fact) => fact.validFrom ?? fact.createdAt ?? [])
		.sort();
	const revision = (previous?.revision ?? 0) + 1;
	const historyId = old ? `${id}:v${previous?.revision ?? 1}` : null;
	const consolidation: MemoryConsolidation = {
		version: 1,
		kind,
		entityKey: target.entityKey,
		topicKey: target.topicKey,
		revision,
		fingerprint,
		state,
		evidence: {
			version: 1,
			sources: citations,
			supportCount: citations.length,
			state: state === "live" ? "live" : "held",
		},
		sourceHashes: Object.fromEntries(
			await Promise.all(
				sources.map(async (source) => [
					source.id,
					await consolidationDigest(source.content),
				]),
			),
		),
		scope: {
			tediId: target.tediId,
			visibility: target.visibility,
			memoryScope: target.memoryScope,
		},
		observationIds: options.observationIds ?? [],
		firstSeen: seen[0] ?? previous?.firstSeen ?? null,
		lastSeen: seen.at(-1) ?? previous?.lastSeen ?? null,
		previousVersionId: historyId,
		isHistory: false,
		refresh: {
			at: now,
			reason: removed.length
				? "source_invalidated"
				: options.disputed
					? "contradiction"
					: old
						? "source_changed"
						: "new_evidence",
			sourceFactIds: [
				...new Set([
					...(options.changedSourceIds ?? []),
					...citations.map((s) => s.id),
					...removed,
				]),
			],
			removedSourceFactIds: removed,
			previousText: old?.content ?? null,
		},
	};
	const values: NewMemoryFact = {
		id,
		organizationId: orgId,
		tediId: target.tediId,
		visibility: target.visibility,
		memoryScope: target.memoryScope,
		domainId: sources[0]?.domainId ?? old?.domainId,
		topicKey: `${kind}:${target.entityKey}:${target.topicKey ?? ""}`,
		content: text,
		summary: text,
		factType: "pattern",
		status: "active",
		confidence: sources.length
			? sources.reduce((sum, fact) => sum + fact.confidence, 0) / sources.length
			: 0,
		source: `consolidation://${kind}`,
		usePolicy:
			state === "live" ? "can_use_as_evidence" : "do_not_inject_automatically",
		reviewStatus:
			state === "disputed"
				? "disputed"
				: state === "live"
					? "evidence_only"
					: "stale",
		metadata: { consolidation },
		validTo: null,
		archivedAt: null,
		updatedAt: now,
	};
	if (old) {
		// The immutable previous version and CAS head update share one D1 batch.
		// A concurrent refresh may add the same snapshot, but cannot overwrite a newer head.
		await db.batch([
			db
				.insert(memoryFacts)
				.values({
					...old,
					id: historyId!,
					validTo: now,
					archivedAt: now,
					usePolicy: "do_not_inject_automatically",
					metadata: {
						...old.metadata,
						consolidation: { ...previous!, isHistory: true },
					},
				})
				.onConflictDoNothing(),
			db
				.update(memoryFacts)
				.set(values)
				.where(
					and(
						eq(memoryFacts.organizationId, orgId),
						eq(memoryFacts.id, id),
						sql`${memoryFacts.metadata} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${jsonParameter(db, old.metadata)}`,
					),
				),
		]);
	} else
		await db.batch([
			db.insert(memoryFacts).values(values).onConflictDoNothing(),
		]);
	return readConsolidationHead(db, tenantScope, id);
}

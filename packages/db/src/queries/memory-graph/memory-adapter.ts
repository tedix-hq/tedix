import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import { recordOwnerInstructionEdges } from "../decision-graph-writers/owner-instructions";
import { refreshConsolidatedForFact } from "./consolidation";
import { hashValue } from "@tedix/agent-governance/hash";
import type {
	Actor,
	MemoryAdapter,
	MemoryEntry,
	MemoryProvenance,
	MemoryRevision,
	MemoryReviewState,
	MemoryWriteInput,
} from "@tedix/agent-governance/types";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { prefixedColumns } from "../../utils/select";
import {
	memoryFacts as d1MemoryFacts,
	type MemoryFact,
	type NewMemoryFact,
} from "../../schema/memory-facts";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

/** List recorded receipts without returning historical fact text. */
export function listRecentOrganizationMemoryRevisions(
	db: DbQueryClient,
	scope: TenantScope,
	limit: number,
) {
	const { organizationId } = normalizeTenantScope(scope);
	const facts = coreTable(db, d1MemoryFacts);
	const historyPath = ["memoryAdapterRevisions"];
	const history = sql`CASE WHEN ${jsonType(db, facts.metadata, historyPath)} = 'array'
		THEN ${jsonRead(db, facts.metadata, historyPath, "json")} ELSE ${jsonParameter(db, [])} END`;
	const revisions =
		coreStore(db) === "postgres"
			? sql`jsonb_array_elements(${history}) AS receipt(value)`
			: sql`json_each(${history}) AS receipt`;
	const receipt = sql`receipt.value`;
	const writtenAt = sql<string>`${jsonRead(db, receipt, ["writtenAt"])}`;
	const revision =
		sql<number>`${jsonRead(db, receipt, ["revision"], "number")}`.mapWith(
			Number,
		);
	// Captured revisions carry the fact's SQL CURRENT_TIMESTAMP form (a space,
	// no milliseconds) beside adapter ISO times; compare them as instants.
	const revisionTime =
		coreStore(db) === "postgres"
			? sql`nullif(${writtenAt}, '')::timestamp`
			: sql`julianday(${writtenAt})`;
	return db
		.select({
			factId: facts.id,
			factPreview:
				sql<string>`substr(coalesce(nullif(${facts.summary}, ''), ${facts.content}), 1, 120)`.as(
					"fact_preview",
				),
			revisionId: sql<string>`${jsonRead(db, receipt, ["revisionId"])}`.as(
				"revision_id",
			),
			revision: revision.as("revision_number"),
			writtenAt: writtenAt.as("revision_written_at"),
			actorId:
				sql<string>`${jsonRead(db, receipt, ["provenance", "actor", "id"])}`.as(
					"revision_actor_id",
				),
			actorKind:
				sql<string>`${jsonRead(db, receipt, ["provenance", "actor", "kind"])}`.as(
					"revision_actor_kind",
				),
			source:
				sql<string>`${jsonRead(db, receipt, ["provenance", "source", "surface"])}`.as(
					"revision_source",
				),
		})
		.from(facts)
		.crossJoin(revisions)
		.where(
			and(
				eq(facts.organizationId, organizationId),
				eq(facts.memoryScope, "org"),
				isNull(facts.tediId),
				inArray(facts.visibility, ["org", "shared"]),
			),
		)
		.orderBy(
			sql`${revisionTime} DESC NULLS LAST`,
			desc(facts.id),
			desc(revision),
		)
		.limit(limit);
}

export interface FactChangeRecorder {
	(fact: MemoryFact): Promise<void>;
	/** Remaining daily change slots for this recorder's organization scope. */
	remaining?(organizationId: string): Promise<number>;
	/** Atomically reserve up to count daily change slots before a mutation. */
	reserve?(organizationId: string, count: number): Promise<number>;
}

/** A background recorder refused a mutation because its daily cap is exhausted. */
export class FactChangeBudgetExceeded extends Error {
	readonly code = "FACT_CHANGE_BUDGET_EXCEEDED";
	constructor(readonly organizationId: string) {
		super(
			`Background memory daily change budget exhausted for ${organizationId}`,
		);
		this.name = "FactChangeBudgetExceeded";
	}
}

export class OrganizationMemoryRevisionError extends Error {
	constructor(
		readonly code: "NOT_FOUND" | "CONFLICT",
		message: string,
	) {
		super(message);
	}
}

/** Evidence-only facts are accepted as evidence, not as instructions. */
export function factReviewState(
	status: MemoryFact["reviewStatus"],
): MemoryReviewState {
	switch (status) {
		case "confirmed":
		case "evidence_only":
			return "approved";
		case "rejected":
		case "restricted":
		case "stale":
		case "disputed":
		case "superseded":
			return "rejected";
		default:
			return "pending";
	}
}
export type FactReviewUpdates = Partial<
	Pick<
		MemoryFact,
		| "reviewStatus"
		| "usePolicy"
		| "priority"
		| "visibility"
		| "topicKey"
		| "archivedAt"
		| "status"
		| "lastVerifiedAt"
		| "metadata"
	>
>;

export type FactMutationUpdates = FactReviewUpdates &
	Partial<
		Pick<
			MemoryFact,
			"content" | "summary" | "validTo" | "promotedFrom" | "promotedAt"
		>
	>;

const factStatus = {
	pending: "pending",
	approved: "confirmed",
	rejected: "rejected",
} as const;
const contentFor = (value: unknown): string =>
	typeof value === "string" ? value : JSON.stringify(value);

/** Organization store only. Workspace and personal owners use separate stores.
 * History stays in metadata so no extra rows enter existing recall or graph edges.
 * Callers authorize the organization and operation before constructing this adapter.
 */
export class OrganizationMemoryAdapter implements MemoryAdapter {
	private readonly organizationId: string;
	constructor(
		private readonly db: DbQueryClient,
		scope: TenantScope,
	) {
		if (scope.workspaceId !== undefined)
			throw new Error("Organization memory cannot open a workspace store");
		this.organizationId = normalizeTenantScope(scope).organizationId;
	}
	private async fact(key: string): Promise<MemoryFact | undefined> {
		const memoryFacts = coreTable(this.db, d1MemoryFacts);
		const [fact] = await this.db
			.select(prefixedColumns(memoryFacts, "fact"))
			.from(
				coreStore(this.db) === "postgres"
					? sql`${memoryFacts}`
					: sql`${memoryFacts} INDEXED BY sqlite_autoindex_memory_facts_1`,
			)
			.where(
				and(
					eq(memoryFacts.id, key),
					eq(memoryFacts.organizationId, this.organizationId),
				),
			);
		return fact;
	}
	private async revisions(fact: MemoryFact): Promise<MemoryRevision[]> {
		const history = structuredClone(
			(fact.metadata?.memoryAdapterRevisions ??
				[]) as unknown as MemoryRevision[],
		);
		let current = history.at(-1);
		// Capture a fact written, or edited, by a writer other than this adapter.
		if (!current || contentFor(current.value) !== fact.content) {
			const hash = await hashValue(fact.content);
			current = {
				key: fact.id,
				revisionId: JSON.stringify([fact.id, hash, history.length + 1]),
				revision: history.length + 1,
				value: fact.content,
				hash,
				writtenAt: fact.updatedAt ?? fact.createdAt ?? "",
				provenance: {
					actor: {
						// Legacy ownership is not evidence of authorship.
						id: "memory-graph",
						kind: "system",
						organizationId: this.organizationId,
					},
					source: {
						surface: fact.source ?? "memory-graph",
						...(fact.sourceSessionId ? { traceId: fact.sourceSessionId } : {}),
					},
				},
				review: factReviewState(fact.reviewStatus),
			};
			history.push(current);
		}
		current.review = factReviewState(fact.reviewStatus);
		return history;
	}
	private async entry(fact: MemoryFact): Promise<MemoryEntry> {
		const revisions = await this.revisions(fact);
		const approved = [...revisions]
			.reverse()
			.find((r) => r.review === "approved");
		return {
			key: fact.id,
			current: revisions.at(-1)!,
			...(approved ? { approved } : {}),
		};
	}
	private async save(
		fact: MemoryFact,
		revisions: MemoryRevision[],
		updates: Partial<MemoryFact> = {},
	): Promise<void> {
		const memoryFacts = coreTable(this.db, d1MemoryFacts);
		const matches =
			coreStore(this.db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`;
		// Preserve competing content, metadata and review edits with a CAS.
		// Conflicts are surfaced to the caller.
		const [saved] = await this.db
			.update(memoryFacts)
			.set({
				...updates,
				metadata: {
					...(updates.metadata ?? fact.metadata),
					memoryAdapterRevisions: JSON.parse(
						JSON.stringify(revisions),
					) as JsonValue,
				},
			})
			.where(
				and(
					eq(memoryFacts.id, fact.id),
					eq(memoryFacts.organizationId, this.organizationId),
					sql`${memoryFacts.content} ${matches} ${fact.content}`,
					sql`${memoryFacts.reviewStatus} ${matches} ${fact.reviewStatus}`,
					sql`${memoryFacts.metadata} ${matches} ${fact.metadata === null ? null : jsonParameter(this.db, fact.metadata)}`,
					sql`${memoryFacts.memoryScope} ${matches} ${fact.memoryScope}`,
					sql`${memoryFacts.visibility} ${matches} ${fact.visibility}`,
					sql`${memoryFacts.tediId} ${matches} ${fact.tediId}`,
					sql`${memoryFacts.updatedAt} ${matches} ${fact.updatedAt}`,
				),
			)
			.returning({ id: memoryFacts.id });
		if (!saved)
			throw new OrganizationMemoryRevisionError(
				"CONFLICT",
				"Memory fact changed concurrently",
			);
	}
	private async append(
		input: MemoryWriteInput,
		rolledBackFrom?: string,
		factReview?: { fact: MemoryFact; updates: FactMutationUpdates },
		create?: NewMemoryFact,
	): Promise<MemoryRevision> {
		const memoryFacts = coreTable(this.db, d1MemoryFacts);
		if (!input.key.trim()) throw new Error("Memory key must be nonempty");
		const snapshot = JSON.parse(JSON.stringify(input)) as MemoryWriteInput;
		if (!("value" in snapshot)) throw new Error("Memory value must be JSON");
		const hash = await hashValue(snapshot.value);
		const fact = create
			? undefined
			: (factReview?.fact ?? (await this.fact(snapshot.key)));
		const revisions = fact ? await this.revisions(fact) : [];
		const revision: MemoryRevision = {
			...snapshot,
			revisionId: JSON.stringify([snapshot.key, crypto.randomUUID()]),
			revision: revisions.length + 1,
			hash,
			writtenAt: snapshot.writtenAt ?? new Date().toISOString(),
			review: snapshot.review ?? "pending",
			...(rolledBackFrom ? { rolledBackFrom } : {}),
		};
		revisions.push(revision);
		const updates = {
			content: contentFor(snapshot.value),
			...factReview?.updates,
			reviewStatus: factReview
				? (factReview.updates.reviewStatus ?? factReview.fact.reviewStatus)
				: create
					? create.reviewStatus === undefined
						? "pending"
						: create.reviewStatus
					: factStatus[revision.review],
			updatedAt: revision.writtenAt,
		};
		if (fact) await this.save(fact, revisions, updates);
		else
			await this.db.insert(memoryFacts).values({
				id: snapshot.key,
				organizationId: this.organizationId,
				...(create ?? {
					factType: "technical",
					memoryScope: "org",
					visibility: "org",
					source: snapshot.provenance.source.surface,
				}),
				...updates,
				metadata: {
					...create?.metadata,
					memoryAdapterRevisions: JSON.parse(
						JSON.stringify(revisions),
					) as JsonValue,
				},
			});
		return revision;
	}
	/** Creates retain the caller's fact fields and database defaults. */
	async create(
		fact: NewMemoryFact,
		provenance: MemoryProvenance,
	): Promise<{ fact: MemoryFact; revision: MemoryRevision }> {
		if (fact.organizationId !== this.organizationId)
			throw new Error("Memory fact does not match the organization");
		const revision = await this.append(
			{
				key: fact.id,
				value: fact.content,
				provenance,
				review: factReviewState(fact.reviewStatus ?? "pending"),
			},
			undefined,
			undefined,
			fact,
		);
		const created = (await this.fact(fact.id))!;
		await recordOwnerInstructionEdges(this.db, created);
		return { fact: created, revision };
	}
	/** Capture an existing writer's result without changing its fields or timestamps. */
	async recordChange(
		fact: MemoryFact,
		provenance: MemoryProvenance,
	): Promise<MemoryRevision> {
		if (fact.organizationId !== this.organizationId)
			throw new Error("Memory fact does not match the organization");
		const revisions = structuredClone(
			(fact.metadata?.memoryAdapterRevisions ??
				[]) as unknown as MemoryRevision[],
		);
		const revision: MemoryRevision = {
			key: fact.id,
			revisionId: JSON.stringify([fact.id, crypto.randomUUID()]),
			revision: revisions.length + 1,
			value: fact.content,
			hash: await hashValue(fact.content),
			writtenAt: fact.updatedAt ?? fact.createdAt ?? new Date().toISOString(),
			provenance,
			review: factReviewState(fact.reviewStatus),
		};
		revisions.push(revision);
		await this.save(fact, revisions);
		return revision;
	}
	/** Fact changes keep lifecycle fields and the revision in the same CAS write. */
	async write(
		input: MemoryWriteInput,
		factReview?: { fact: MemoryFact; updates: FactMutationUpdates },
	): Promise<MemoryRevision> {
		if (
			factReview &&
			(factReview.fact.organizationId !== this.organizationId ||
				factReview.fact.id !== input.key)
		)
			throw new Error("Memory review does not match the organization and key");
		const revision = await this.append(input, undefined, factReview);
		if (factReview) await this.refreshFactProjections(input.key);
		return revision;
	}
	private async refreshFactProjections(key: string): Promise<void> {
		const updated = await this.fact(key);
		if (!updated) return;
		await recordOwnerInstructionEdges(this.db, updated);
		await refreshConsolidatedForFact(
			this.db,
			{ organizationId: this.organizationId },
			key,
		);
	}
	async read(key: string): Promise<MemoryEntry | null> {
		const fact = await this.fact(key);
		return fact ? this.entry(fact) : null;
	}
	async history(key: string, snapshot?: MemoryFact): Promise<MemoryRevision[]> {
		const fact = snapshot ?? (await this.fact(key));
		return fact?.id === key && fact.organizationId === this.organizationId
			? this.revisions(fact)
			: [];
	}
	async list(prefix = ""): Promise<MemoryEntry[]> {
		const memoryFacts = coreTable(this.db, d1MemoryFacts);
		const entries: MemoryEntry[] = [];
		// The contract returns all matching keys. Enumerate with bounded index
		// seeks, including NULL sources separately to retain tuple ordering.
		for (const nullSource of [true, false]) {
			let cursor: MemoryFact | undefined;
			while (true) {
				const page: MemoryFact[] = await this.db
					.select(prefixedColumns(memoryFacts, "fact"))
					.from(
						coreStore(this.db) === "postgres"
							? sql`${memoryFacts}`
							: sql`${memoryFacts} INDEXED BY idx_memory_facts_org_source_id`,
					)
					.where(
						and(
							eq(memoryFacts.organizationId, this.organizationId),
							nullSource
								? isNull(memoryFacts.source)
								: sql`${memoryFacts.source} >= ''`,
							cursor
								? nullSource
									? sql`${memoryFacts.id} > ${cursor.id}`
									: sql`(${memoryFacts.source}, ${memoryFacts.id}) > (${cursor.source}, ${cursor.id})`
								: undefined,
						),
					)
					.orderBy(asc(memoryFacts.source), asc(memoryFacts.id))
					.limit(100);
				for (const fact of page)
					if (fact.id.startsWith(prefix)) entries.push(await this.entry(fact));
				if (page.length < 100) break;
				cursor = page.at(-1);
			}
		}
		return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	}
	private revisionKey(revisionId: string): string | undefined {
		try {
			const value: unknown = JSON.parse(revisionId);
			return Array.isArray(value) && typeof value[0] === "string"
				? value[0]
				: undefined;
		} catch {
			return undefined;
		}
	}
	async review(
		revisionId: string,
		decision: "approve" | "reject",
		reviewer: Actor,
		note?: string,
	): Promise<MemoryRevision> {
		const key = this.revisionKey(revisionId);
		const fact = key === undefined ? undefined : await this.fact(key);
		const revisions = fact ? await this.revisions(fact) : [];
		const revision = revisions.find((r) => r.revisionId === revisionId);
		if (!fact || !revision)
			throw new Error(`Unknown memory revision ${revisionId}`);
		if (revision.review !== "pending")
			throw new Error(`Revision ${revisionId} was already ${revision.review}`);
		revision.review = decision === "approve" ? "approved" : "rejected";
		revision.reviewedBy = reviewer.id;
		revision.reviewedAt = new Date().toISOString();
		if (note) revision.reviewNote = note;
		await this.save(
			fact,
			revisions,
			revision === revisions.at(-1)
				? { reviewStatus: factStatus[revision.review] }
				: {},
		);
		return revision;
	}
	async rollback(
		key: string,
		toRevisionId: string,
		provenance: MemoryProvenance,
		authorizedFact?: MemoryFact,
	): Promise<MemoryRevision> {
		const fact = authorizedFact ?? (await this.fact(key));
		if (!fact || fact.id !== key || fact.organizationId !== this.organizationId)
			throw new OrganizationMemoryRevisionError(
				"NOT_FOUND",
				`Revision ${toRevisionId} is not a revision of ${key}`,
			);
		const history = await this.revisions(fact);
		const target = history.find((r) => r.revisionId === toRevisionId);
		if (!target)
			throw new OrganizationMemoryRevisionError(
				"NOT_FOUND",
				`Revision ${toRevisionId} is not a revision of ${key}`,
			);
		if (authorizedFact && target === history.at(-1))
			throw new OrganizationMemoryRevisionError(
				"CONFLICT",
				"Choose an earlier memory revision",
			);
		const reviewStatus = authorizedFact
			? factReviewState(fact.reviewStatus) === "rejected"
				? fact.reviewStatus
				: "pending"
			: factStatus[target.review === "approved" ? "approved" : "pending"];
		const revision = await this.append(
			{
				key,
				value: target.value,
				provenance,
				review: factReviewState(reviewStatus),
			},
			toRevisionId,
			{
				fact,
				updates: {
					reviewStatus,
					...(authorizedFact && contentFor(target.value) !== fact.content
						? { summary: null, lastVerifiedAt: null }
						: {}),
				},
			},
		);
		if (authorizedFact) await this.refreshFactProjections(key);
		return revision;
	}
}

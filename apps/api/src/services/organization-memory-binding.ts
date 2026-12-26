import { createError, ErrorCodes } from "../rpc/orpc";
import { evaluateCall } from "@tedix/agent-governance/compliance";
import type {
	AccountabilityAdapter,
	Actor,
	MemoryProvenance,
	MemoryRevision,
	Source,
} from "@tedix/agent-governance/types";
import { guardedCall } from "@tedix/agent-governance/wrap-binding";
import {
	factReviewState,
	type FactReviewUpdates,
	type FactMutationUpdates,
} from "@tedix/db/queries/memory-graph/fact-review";
import { OrganizationMemoryAdapter } from "@tedix/db/queries/memory-graph/memory-adapter";
import type { FactChangeRecorder } from "@tedix/db/queries/memory-graph/fact-change-recorder";
import {
	getBackgroundMemoryChangeSlotsRemaining,
	reserveBackgroundMemoryChangeSlots,
} from "@tedix/db/queries/background-memory-budget";
import type { MemoryFact, NewMemoryFact } from "@tedix/db/schema/memory-facts";
import type { DbQueryClient } from "@tedix/db/query-client";
import { auditActor } from "../rpc/audit-helpers";
import type { BaseContext } from "../rpc/context";
import {
	appendChangeRecord,
	getChangeRecord,
	listChangeRecords,
} from "./organization-log";

/** Learned and written rules share this topic; only the rule tools decide them. */
export function isRuleFact(
	fact: Pick<NewMemoryFact, "metadata" | "topicKey">,
): boolean {
	return Boolean(
		fact.metadata?.managedRule || fact.topicKey?.startsWith("learning-feed:"),
	);
}

/** Would this update decide a rule, or turn another memory into one? */
function decidesRule(fact: MemoryFact, updates: FactMutationUpdates): boolean {
	if (updates.topicKey?.startsWith("learning-feed:")) return true;
	if (!isRuleFact(fact)) return false;
	return (
		Boolean(fact.metadata?.managedRule) ||
		updates.content !== undefined ||
		updates.reviewStatus !== undefined ||
		updates.usePolicy !== undefined ||
		updates.visibility !== undefined ||
		updates.topicKey !== undefined ||
		updates.archivedAt === null
	);
}

/** Call only after the procedure's existing authorization and admission checks. */
async function recordOrganizationMemoryChange<
	T extends { revision: MemoryRevision },
>(
	db: DbQueryClient,
	fact: { id: string; organizationId: string },
	actor: Actor,
	source: Source,
	operation: string,
	args: unknown,
	execute: (provenance: MemoryProvenance) => Promise<T>,
): Promise<T> {
	const changeRecordId = crypto.randomUUID();
	const accountability: AccountabilityAdapter = {
		append: async (record) =>
			Object.freeze(
				await appendChangeRecord(fact.organizationId, {
					...record,
					id: changeRecordId,
				}),
			),
		get: (id) => getChangeRecord(fact.organizationId, id),
		list: (query) => listChangeRecords(fact.organizationId, query ?? {}),
		export: async () => ({
			exportedAt: new Date().toISOString(),
			records: await listChangeRecords(fact.organizationId, {}),
		}),
	};
	const { result } = await guardedCall(
		{
			actor,
			source,
			resource: `memory:organization:${fact.id}`,
			operation,
			args,
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		},
		() => execute({ actor, source, changeRecordId }),
		{
			compliance: {
				check: async (call) =>
					evaluateCall({
						riskTier: call.riskTier,
						blastRadius: call.blastRadius,
						approval: "not_required",
					}),
				record: async () => {},
			},
			accountability,
			after: async ({ revision }) => ({
				revisionId: revision.revisionId,
				hash: revision.hash,
			}),
		},
	);
	return result;
}

export async function storeOrganizationMemoryReview(
	db: DbQueryClient,
	fact: MemoryFact,
	updates: FactReviewUpdates,
	actor: Actor,
): Promise<void> {
	if (isRuleFact(fact) || decidesRule(fact, updates))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Use the rule tools to review this rule",
		);
	const adapter = new OrganizationMemoryAdapter(db, {
		organizationId: fact.organizationId,
	});
	await recordOrganizationMemoryChange(
		db,
		fact,
		actor,
		{ surface: "memory_graph_review" },
		"review",
		{ factId: fact.id, ...updates },
		async (provenance) => ({
			revision: await adapter.write(
				{
					key: fact.id,
					value: fact.content,
					provenance,
					review: factReviewState(updates.reviewStatus ?? fact.reviewStatus),
					reviewedBy: actor.id,
					reviewedAt: new Date().toISOString(),
				},
				{ fact, updates },
			),
		}),
	);
}

export async function rollbackOrganizationMemoryRevision(
	db: DbQueryClient,
	fact: MemoryFact,
	actor: Actor,
	revisionId: string,
): Promise<MemoryRevision> {
	if (isRuleFact(fact))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Use the rule tools to change this rule",
		);
	const adapter = new OrganizationMemoryAdapter(db, {
		organizationId: fact.organizationId,
	});
	const { revision } = await recordOrganizationMemoryChange(
		db,
		fact,
		actor,
		{ surface: "memory_graph_rollback" },
		"rollback",
		{ factId: fact.id, revisionId },
		async (provenance) => ({
			revision: await adapter.rollback(fact.id, revisionId, provenance, fact),
		}),
	);
	return revision;
}

/** One accountable write per changed fact, including secondary lifecycle changes. */
export function organizationMemoryWriter(
	context: BaseContext,
	surface: string,
) {
	const initiatingActor = auditActor(context);
	const actorFor = (organizationId: string): Actor => ({
		id: initiatingActor.actorId,
		kind: initiatingActor.actorType,
		organizationId,
	});
	return {
		async create(fact: NewMemoryFact): Promise<MemoryFact> {
			if (isRuleFact(fact))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Use the rule tools to create this rule",
				);
			const adapter = new OrganizationMemoryAdapter(context.db, {
				organizationId: fact.organizationId,
			});
			const { fact: created } = await recordOrganizationMemoryChange(
				context.db,
				fact,
				actorFor(fact.organizationId),
				{ surface },
				"create",
				fact,
				(provenance) => adapter.create(fact, provenance),
			);
			return created;
		},
		async update(
			fact: MemoryFact,
			updates: FactMutationUpdates,
			operation = "update",
		): Promise<void> {
			if (decidesRule(fact, updates))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Use the rule tools to change this rule",
				);
			const adapter = new OrganizationMemoryAdapter(context.db, {
				organizationId: fact.organizationId,
			});
			await recordOrganizationMemoryChange(
				context.db,
				fact,
				actorFor(fact.organizationId),
				{ surface },
				operation,
				{ factId: fact.id, ...updates },
				async (provenance) => ({
					revision: await adapter.write(
						{
							key: fact.id,
							value: updates.content ?? fact.content,
							provenance,
							review: factReviewState(
								updates.reviewStatus === undefined
									? fact.reviewStatus
									: updates.reviewStatus,
							),
						},
						{ fact, updates },
					),
				}),
			);
		},
	};
}

export const BACKGROUND_MEMORY_DAILY_CHANGE_LIMIT = 2_000;

/** Background queries report only their successfully changed rows, never bookkeeping. */
export function backgroundOrganizationMemoryRecorder(
	db: DbQueryClient,
	surface: string,
	operation: string,
	dailyLimit: number = BACKGROUND_MEMORY_DAILY_CHANGE_LIMIT,
): FactChangeRecorder {
	const record = async (fact: MemoryFact): Promise<void> => {
		const adapter = new OrganizationMemoryAdapter(db, {
			organizationId: fact.organizationId,
		});
		await recordOrganizationMemoryChange(
			db,
			fact,
			{ id: surface, kind: "system", organizationId: fact.organizationId },
			{ surface },
			operation,
			{ factId: fact.id },
			async (provenance) => ({
				revision: await adapter.recordChange(fact, provenance),
			}),
		);
	};
	const remaining = async (organizationId: string): Promise<number> =>
		getBackgroundMemoryChangeSlotsRemaining(db, {
			organizationId,
			dailyLimit,
		});
	const reserve = async (
		organizationId: string,
		count: number,
	): Promise<number> => {
		const result = await reserveBackgroundMemoryChangeSlots(db, {
			organizationId,
			maxSlots: count,
			dailyLimit,
		});
		if (result.logCap) {
			console.warn(
				`[background-memory] daily change cap reached organizationId=${organizationId} day=${new Date().toISOString().slice(0, 10)} limit=${dailyLimit}`,
			);
		}
		return result.reserved;
	};
	return Object.assign(record, { remaining, reserve });
}

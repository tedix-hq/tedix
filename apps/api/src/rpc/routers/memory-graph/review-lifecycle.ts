import { auditActor } from "../../audit-helpers";
import {
	OrganizationMemoryAdapter,
	OrganizationMemoryRevisionError,
	type FactMutationUpdates,
} from "@tedix/db/queries/memory-graph/memory-adapter";
import { listRecentOrganizationMemoryRevisions } from "@tedix/db/queries/memory-graph/memory-revisions";
import {
	organizationMemoryWriter,
	rollbackOrganizationMemoryRevision,
	storeOrganizationMemoryReview,
} from "../../../services/organization-memory-binding";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { createEdge } from "@tedix/db/queries/memory-graph/edges";
import {
	findCurrentFactsByTopicKey,
	getFactById,
} from "@tedix/db/queries/memory-graph/facts";
import {
	countActiveFactsUpTo,
	searchFacts,
} from "@tedix/db/queries/memory-graph/fact-search";
import { getDomainByName } from "@tedix/db/queries/memory-graph/domains";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { withOrg } from "../../org-scope";
import { resolveMemoryFactReviewUpdates } from "./memory-fact-review";
import { authed } from "./policy-operations";

import {
	deleteFactProjection,
	reconcileFactProjection,
} from "./fact-projection";

export // =============================================================================
// PROMOTE
// =============================================================================

const promote = authed.promote
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const memory = organizationMemoryWriter(context, "memory_graph_promote");
		const fact = await getFactById(
			context.db,
			{ organizationId: orgId },
			input.factId,
		);
		if (!fact) throw createError(ErrorCodes.NOT_FOUND, "Fact not found");
		if (fact.organizationId !== orgId)
			throw createError(ErrorCodes.UNAUTHORIZED, "Not your fact");
		const now = new Date().toISOString();
		const targetPriority = input.priority ?? fact.priority ?? "active";
		if (input.visibility === "org" && fact.tediId) {
			if (targetPriority === "core" && fact.domainId) {
				const coreFacts = await searchFacts(context.db, {
					organizationId: orgId,
					domainId: fact.domainId,
					limit: 21,
				});
				const currentCore = coreFacts.filter((f) => f.priority === "core");
				if (currentCore.length >= 20) {
					const oldest = currentCore.sort((a, b) => {
						const aTime = a.lastAccessedAt ?? a.createdAt ?? "";
						const bTime = b.lastAccessedAt ?? b.createdAt ?? "";
						return aTime.localeCompare(bTime);
					})[0];
					if (oldest) {
						await memory.update(oldest, {
							priority: "active",
						});
					}
				}
			}
			const topicKey = input.topicKey ?? fact.topicKey ?? null;
			const promoted = await memory.create({
				id: crypto.randomUUID(),
				organizationId: orgId,
				tediId: null,
				domainId: fact.domainId,
				content: fact.content,
				summary: fact.summary,
				factType: fact.factType,
				confidence: fact.confidence,
				validFrom: now,
				validTo: null,
				status: "active",
				source: fact.source,
				sourceSessionId: fact.sourceSessionId,
				sourceUrl: fact.sourceUrl,
				sourceHash: fact.sourceHash,
				topicKey,
				memoryScope: "org",
				usePolicy: input.usePolicy ?? fact.usePolicy ?? "can_use_as_evidence",
				reviewStatus: input.reviewStatus ?? "confirmed",
				metadata: {
					...fact.metadata,
					memoryScope: "org",
					visibility: "org",
					promotedFrom: fact.id,
					promotedAt: now,
					...(topicKey
						? {
								topicKey,
							}
						: {}),
				},
				priority: targetPriority,
				visibility: "org",
				promotedFrom: fact.id,
				promotedAt: now,
				accessCount: 0,
				usageCount: 0,
				archivedAt: null,
				createdAt: now,
				updatedAt: now,
			});
			await createEdge(
				context.db,
				{ organizationId: orgId },
				{
					id: crypto.randomUUID(),
					sourceFactId: promoted.id,
					targetFactId: fact.id,
					relationType: "promoted_from",
					strength: 1,
					context: "Validated tedi evidence promoted into org memory",
				},
			);
			await reconcileFactProjection(context, promoted);
			if (topicKey) {
				const currentFacts = await findCurrentFactsByTopicKey(
					context.db,
					{ organizationId: orgId },
					topicKey,
					{
						memoryScope: "org",
					},
				);
				for (const current of currentFacts) {
					if (current.id === promoted.id) continue;
					await memory.update(
						current,
						{
							validTo: new Date().toISOString(),
							reviewStatus: "superseded",
							metadata: {
								...current.metadata,
								invalidationReason: `Superseded by promoted fact ${promoted.id} for topic ${topicKey}`,
							},
						},
						"supersede",
					);
					await deleteFactProjection(context, current);
					await createEdge(
						context.db,
						{ organizationId: orgId },
						{
							id: crypto.randomUUID(),
							sourceFactId: promoted.id,
							targetFactId: current.id,
							relationType: "supersedes",
							strength: 1,
							context: `Topic-key supersession: ${topicKey}`,
						},
					);
				}
			}
			return {
				fact: promoted,
			};
		}
		const updates: FactMutationUpdates = {
			visibility: input.visibility,
			promotedFrom: fact.id,
			promotedAt: now,
		};
		if (input.topicKey !== undefined) updates.topicKey = input.topicKey;
		if (input.usePolicy !== undefined) updates.usePolicy = input.usePolicy;
		if (input.reviewStatus !== undefined)
			updates.reviewStatus = input.reviewStatus;

		// If promoting to core priority, enforce max 20 core facts per domain
		if (input.priority === "core" && fact.domainId) {
			const coreFacts = await searchFacts(context.db, {
				organizationId: orgId,
				domainId: fact.domainId,
				limit: 21,
			});
			const currentCore = coreFacts.filter((f) => f.priority === "core");
			if (currentCore.length >= 20) {
				// Demote the oldest (least recently accessed) core fact to active
				const oldest = currentCore.sort((a, b) => {
					const aTime = a.lastAccessedAt ?? a.createdAt ?? "";
					const bTime = b.lastAccessedAt ?? b.createdAt ?? "";
					return aTime.localeCompare(bTime);
				})[0];
				if (oldest) {
					await memory.update(oldest, {
						priority: "active",
					});
				}
			}
			updates.priority = "core";
		} else if (input.priority) {
			updates.priority = input.priority;
		}
		// The core-limit demotion above may have changed this same fact.
		const current = await getFactById(
			context.db,
			{ organizationId: orgId },
			fact.id,
		);
		if (!current) throw createError(ErrorCodes.NOT_FOUND, "Fact not found");
		await memory.update(current, updates, "promote");
		const updated = await getFactById(
			context.db,
			{ organizationId: orgId },
			input.factId,
		);
		await reconcileFactProjection(context, updated!);
		return {
			fact: updated!,
		};
	});

// =============================================================================
// REVIEW
// =============================================================================

export // =============================================================================
// REVIEW
// =============================================================================

const review = authed.review
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const fact = await getFactById(
			context.db,
			{ organizationId: orgId },
			input.factId,
		);
		if (!fact) throw createError(ErrorCodes.NOT_FOUND, "Fact not found");
		if (fact.organizationId !== orgId)
			throw createError(ErrorCodes.UNAUTHORIZED, "Not your fact");
		const reviewerTediId = input.tediId ?? context.tediId ?? null;
		if (reviewerTediId) {
			const reviewer = await getTediById(context.db, reviewerTediId);
			if (!reviewer || reviewer.organizationId !== orgId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Reviewer tedi does not belong to this organization",
				);
			}
		}
		const now = new Date().toISOString();
		const updates = resolveMemoryFactReviewUpdates(input, {
			now,
			existingMetadata: fact.metadata,
			reviewerTediId,
			reviewerAuthType: context.authType ?? null,
		});
		const actor = auditActor(context);
		await storeOrganizationMemoryReview(context.db, fact, updates, {
			id: actor.actorId,
			kind: actor.actorType,
			organizationId: orgId,
		});
		const updated = await getFactById(
			context.db,
			{ organizationId: orgId },
			input.factId,
		);
		await reconcileFactProjection(context, updated!);
		return {
			fact: updated!,
		};
	});

async function organizationRevisionFact(
	context: BaseContext,
	organizationId: string,
	factId: string,
): Promise<MemoryFact> {
	const fact = await getFactById(context.db, { organizationId }, factId);
	if (
		!fact ||
		fact.memoryScope !== "org" ||
		fact.tediId !== null ||
		(fact.visibility !== "org" && fact.visibility !== "shared")
	)
		throw createError(ErrorCodes.NOT_FOUND, "Organization fact not found");
	return fact;
}

export const listRevisions = authed.listRevisions
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { organizationId } = context;
		const fact = await organizationRevisionFact(
			context,
			organizationId,
			input.factId,
		);
		const history = await new OrganizationMemoryAdapter(context.db, {
			organizationId,
		}).history(fact.id, fact);
		return {
			revisions: history
				.reverse()
				.filter(
					(revision) =>
						input.beforeRevision === undefined ||
						revision.revision < input.beforeRevision,
				)
				.slice(0, input.limit),
		};
	});

export const listRecentRevisions = authed.listRecentRevisions
	.use(AUTHZ.memoryRead)
	.use(withOrg)
	.handler(async ({ input, context }) => ({
		revisions: await listRecentOrganizationMemoryRevisions(
			context.db,
			{ organizationId: context.organizationId },
			input.limit,
		),
	}));

export const rollbackRevision = authed.rollbackRevision
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { organizationId } = context;
		const fact = await organizationRevisionFact(
			context,
			organizationId,
			input.factId,
		);
		const { actorId: id, actorType: kind } = auditActor(context);
		try {
			const revision = await rollbackOrganizationMemoryRevision(
				context.db,
				fact,
				{ id, kind, organizationId },
				input.revisionId,
			);
			const updated = await getFactById(
				context.db,
				{ organizationId },
				fact.id,
			);
			if (updated) await reconcileFactProjection(context, updated);
			return revision;
		} catch (error) {
			if (error instanceof OrganizationMemoryRevisionError)
				throw createError(error.code, error.message);
			throw error;
		}
	});

// =============================================================================
// REINDEX (admin: rebuild vector index from D1)
// =============================================================================

export // =============================================================================
// REINDEX (admin: rebuild vector index from D1)
// =============================================================================

const reindex = authed.reindex
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const scope = { organizationId: context.organizationId };
		const startedAt = Date.now();
		const domain = input.domain
			? await getDomainByName(context.db, scope, input.domain)
			: undefined;
		// Report at most 1,000 skipped facts without loading the matching rows.
		const skipped =
			input.domain && !domain
				? 0
				: (
						await countActiveFactsUpTo(context.db, scope, 1_000, {
							tediId: input.tediId,
							domainId: domain?.id,
						})
					).count;
		return {
			indexed: 0,
			skipped,
			errors: 0,
			durationMs: Date.now() - startedAt,
		};
	});

// =============================================================================
// GAPS
// =============================================================================

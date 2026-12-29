import { withoutRuleDrafts } from "@tedix/db/schema/memory-fact-policy";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { getRelatedFactsForFacts } from "@tedix/db/queries/memory-graph/edges";
import { FactSchema } from "@tedix/api-contract/schemas/memory-graph";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError, skipOutputValidation } from "../../orpc";
import {
	type FactType,
	findCurrentFactsByTopicKey,
} from "@tedix/db/queries/memory-graph/facts";
import { chatMemoryReader } from "../../../services/chat-memory-reader";
import {
	boundRecall,
	HYBRID_RECALL_BUDGET_MS,
	recallMemoryFacts,
	type HybridRecallResult,
	type RecallProvenance,
} from "../../../services/memory-hybrid-recall";
import {
	hydrateRecall,
	recordRecallAccess,
} from "@tedix/db/queries/memory-graph/hybrid-recall";
import { episodeTraceId } from "../../episode-trace";
import { getDomainByName } from "@tedix/db/queries/memory-graph/domains";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { insertRuntimeEvent } from "../cognitive-runtime/events-policy";
import { resolveTediRuntimeBackend } from "../cognitive-runtime/runtime-event-normalize";
import { isMemorySearchFactEligible } from "../../../services/memory-search-filter";
import { withOrg } from "../../org-scope";
import {
	cheapHash,
	getHeader,
	logMemorySearch,
	measureSearchPhase,
} from "./memory-search-logging";
import {
	callerTediScope,
	lastFactCount,
	readsPrivateMemoryOf,
	recentFactCount,
} from "./memory-search-scope";
import { authed } from "./policy-operations";

const searchProcedure = authed.search
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const {
			query: rawQuery,
			topicKey: rawTopicKey,
			tediId: inputTediId,
			domain,
			factType,
			minConfidence,
			topK,
			includeRelated,
			includeGraphAnchors,
		} = input;
		// An authenticated tedi principal is its own visibility scope. Everyone
		// else gets the least-privileged org + shared read, plus the private
		// facts of their own personal tedi.
		callerTediScope(inputTediId, context);
		const named = inputTediId
			? await getTediByIdForOrganization(context.db, inputTediId, orgId)
			: undefined;
		if (inputTediId && !named)
			throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		const tediId =
			context.tediId ??
			(named && readsPrivateMemoryOf(named, context) ? named.id : undefined);
		const chatReader = await chatMemoryReader(context, inputTediId);
		const topicKey = rawTopicKey?.trim() || undefined;
		const query = rawQuery?.trim() || topicKey || "";
		const requestedTopK = topK ?? 10;
		const timings: Record<string, number> = {};
		const traceId = episodeTraceId(context.headers) ?? crypto.randomUUID();
		const searchStartedAt = Date.now();
		const deadline = performance.now() + HYBRID_RECALL_BUDGET_MS;
		const remaining = () => Math.max(0, deadline - performance.now());
		logMemorySearch(context, "start", {
			traceId,
			authType: context.authType,
			caller: getHeader(context, "X-Tedix-Caller"),
			callerSource: getHeader(context, "X-Tedix-Caller-Source"),
			contextTediId: context.tediId,
			inputTediId,
			effectiveTediId: tediId,
			orgId,
			origin: getHeader(context, "Origin"),
			referer: getHeader(context, "Referer"),
			userAgent: getHeader(context, "User-Agent"),
			queryLength: query.length,
			topicKey,
			topK: requestedTopK,
			includeRelated: Boolean(includeRelated),
			domain,
			factType,
		});

		let domainId: string | undefined;
		if (domain) {
			const d = await measureSearchPhase(timings, "domainMs", () =>
				getDomainByName(context.db, { organizationId: orgId }, domain),
			);
			domainId = d?.id;
		}
		const unknownDomain = Boolean(domain && !domainId);

		let results: Array<{
			factId: string;
			score: number;
			provenance?: RecallProvenance;
		}> = [];
		let hybridResults: HybridRecallResult[] | undefined;
		let retrievalBackend = "d1_topic";
		let recallOutcome = unknownDomain ? "empty" : "matched";
		if (!unknownDomain && topicKey) {
			const topicFacts = await measureSearchPhase(timings, "topicKeyD1Ms", () =>
				findCurrentFactsByTopicKey(
					context.db,
					{ organizationId: orgId },
					topicKey,
					{ withoutWaitingRules: true },
				),
			);
			results = topicFacts.map((fact) => ({ factId: fact.id, score: 1 }));
		}
		if (!unknownDomain && results.length === 0 && query) {
			retrievalBackend = "hybrid";
			try {
				hybridResults = await measureSearchPhase(timings, "hybridMs", () =>
					recallMemoryFacts(context.db, {
						organizationId: orgId,
						tediId,
						chatReader,
						query,
						domainIds: domainId ? [domainId] : undefined,
						factTypes: factType ? [factType] : undefined,
						minConfidence,
						includeGraphAnchors,
						topK: requestedTopK,
						budgetMs: remaining(),
					}),
				);
				results = hybridResults;
				recallOutcome = results.length > 0 ? "matched" : "empty";
			} catch (error) {
				recallOutcome = "error";
				console.error("[memory.search] Hybrid recall failed", {
					orgId,
					tediId: tediId ?? null,
					exception: safeExceptionTopology(error),
				});
			}
		}
		// Hybrid results have already been hydrated and canonically filtered.
		const candidateLimit = Math.min(
			results.length,
			Math.max(requestedTopK * 2, requestedTopK),
		);
		const candidateResults = results.slice(0, candidateLimit);
		const facts =
			hybridResults?.map((result) => result.fact) ??
			(await measureSearchPhase(timings, "hydrateFactsMs", () =>
				hydrateRecall(
					context.db,
					{
						organizationId: orgId,
						tediId,
						chatReader,
						includeGraphAnchors,
					},
					candidateResults.map((r) => r.factId),
				),
			));
		const factById = new Map(facts.map((fact) => [fact.id, fact]));
		const hydratedResults = candidateResults
			.map((r) => {
				const fact = factById.get(r.factId);
				if (!fact) return null;
				if (
					!isMemorySearchFactEligible(fact, {
						orgId,
						tediId,
						readsChats: Boolean(chatReader),
						domainId,
						factType: factType as FactType | undefined,
						minConfidence,
						includeGraphAnchors,
					})
				) {
					return null;
				}
				return {
					factId: r.factId,
					score: r.score,
					provenance: r.provenance,
					fact: FactSchema.parse(withoutRuleDrafts(fact)),
				};
			})
			.filter((r): r is NonNullable<typeof r> => r !== null)
			.slice(0, requestedTopK);
		const relatedFactsByFactId = includeRelated
			? await measureSearchPhase(timings, "relatedFactsMs", () =>
					getRelatedFactsForFacts(
						context.db,
						{ organizationId: orgId },
						hydratedResults.map((r) => r.factId),
					),
				)
			: undefined;
		if (relatedFactsByFactId) {
			const relatedIds = [
				...new Set(
					[...relatedFactsByFactId.values()].flatMap((rows) =>
						rows.map((fact) => fact.id),
					),
				),
			];
			const eligibleRelated = new Set(
				(
					await hydrateRecall(
						context.db,
						{ organizationId: orgId, tediId, includeGraphAnchors },
						relatedIds,
					)
				).map((fact) => fact.id),
			);
			for (const [factId, rows] of relatedFactsByFactId)
				relatedFactsByFactId.set(
					factId,
					rows
						.filter((fact) => eligibleRelated.has(fact.id))
						.map(withoutRuleDrafts),
				);
		}
		const searchResults = hydratedResults.map((result) => {
			const relatedFacts = relatedFactsByFactId?.get(result.factId);
			return {
				...result,
				...(relatedFacts
					? {
							relatedFacts,
						}
					: {}),
			};
		});
		// Informational counting must not queue ahead of critical D1 reads.
		const countWork = measureSearchPhase(timings, "countFactsMs", () =>
			recentFactCount(context.db, orgId),
		).catch(() => undefined);
		context.waitUntil?.(countWork);
		const totalPromise = boundRecall(
			() => countWork,
			Math.min(50, remaining()),
			undefined,
		);
		const accessWork = recordRecallAccess(
			context.db,
			{ organizationId: orgId },
			searchResults.map((result) => result.factId),
			input.recordAccess !== false,
		).catch((error) => {
			console.warn("[memory.search] Access bookkeeping failed", {
				orgId,
				error: error instanceof Error ? error.name : "unknown",
			});
		});
		context.waitUntil?.(accessWork);
		const total = await totalPromise;
		logMemorySearch(context, "complete", {
			traceId,
			totalMs: Date.now() - searchStartedAt,
			...timings,
			rawResultCount: results.length,
			candidateCount: candidateResults.length,
			hydratedCount: hydratedResults.length,
			returnedCount: searchResults.length,
			relatedExpanded: Boolean(includeRelated),
			selectedFactIds: searchResults.map((result) => result.factId),
			retrievalBackend,
			recallOutcome,
			contentBackend: "d1",
		});

		// Brain retrieval span + memory.retrieved event — put each retrieval on
		// the runtime spine so a decision episode can show what was retrieved (and,
		// once cited/ignored signals land, what was used). Privacy: the raw query
		// is hashed, not stored. Tedi-scoped retrievals only.
		if (tediId) {
			context.waitUntil?.(
				resolveTediRuntimeBackend(context, tediId)
					.then((runtimeBackend) =>
						insertRuntimeEvent(context, {
							organizationId: orgId,
							tediId,
							kind: "memory.retrieved",
							runtimeBackend,
							runtimeMetadata: {
								traceId,
							},
							payload: {
								traceId,
								queryHash: cheapHash(query),
								topK: requestedTopK,
								retrievalBackend,
								recallOutcome,
								contentBackend: "d1",
								hydrateFactsMs: timings.hydrateFactsMs ?? null,
								rawResultCount: results.length,
								hydratedCount: hydratedResults.length,
								returnedCount: searchResults.length,
								factIds: searchResults.map((r) => r.factId),
							},
							createdAt: new Date().toISOString(),
						}),
					)
					.catch((err) =>
						console.warn("[CognitiveBridge] memory.retrieved emit failed", {
							exception: safeExceptionTopology(err),
						}),
					),
			);
		}
		return {
			results: searchResults,
			totalFacts: Math.max(
				total?.count ?? lastFactCount(orgId) ?? 0,
				searchResults.length,
			),
			...(total === undefined || total.capped
				? { totalFactsApproximate: true }
				: {}),
			query,
			retrievalMs: Date.now() - searchStartedAt,
		};
	});

export const search = skipOutputValidation(searchProcedure);

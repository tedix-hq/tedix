import { organizationMemoryWriter } from "../../../services/organization-memory-binding";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { createEdge } from "@tedix/db/queries/memory-graph/edges";
import { observationNeedsVerification } from "@tedix/context-core/memory-freshness";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	findCurrentFactsByTopicKey,
	findFactBySourceHash,
	getFactsByIds,
	recordFactVerification,
} from "@tedix/db/queries/memory-graph/facts";
import {
	buildBrainWriteQualityEnvelope,
	mergeBrainWriteMetadata,
	shouldEnforceFactAdmission,
} from "../../../services/brain-write-quality";
import {
	evaluateMemoryQuality,
	extractMemoryQualityEvidence,
	memoryQualityDisposition,
	memorySourceEvidenceHash,
	shouldEvaluateAfterTurnMemory,
} from "../../../services/jev-memory-quality";
import {
	resolveMemoryJudgmentRoute,
	type MemoryJudgmentRoute,
} from "../../../services/jev-memory-policy";
import {
	countLinkableSameDomainFacts,
	evaluateFactAdmission,
} from "@tedix/db/queries/fact-lifecycle";
import { episodeTraceId } from "../../episode-trace";
import { noteFactLearned } from "@tedix/db/queries/memory-graph/expertise";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { insertRuntimeEvent } from "../cognitive-runtime/events-policy";
import { resolveTediRuntimeBackend } from "../cognitive-runtime/runtime-event-normalize";
import { withOrg } from "../../org-scope";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	deriveTopicKey,
	resolveMemoryFactOwnership,
	resolveMemoryScope,
	resolveReviewStatus,
	resolveUsePolicy,
} from "./memory-fact-review";
import { getHeader } from "./memory-search-logging";
import { authed } from "./policy-operations";
import {
	agentMemoryProjectionProfileNames,
	deleteCanonicalMemoryProjection,
	reconcileCanonicalMemoryProjection,
} from "../../../integrations/cloudflare/agent-memory";

/**
 * Longest an enforced quality judgment may hold a learn write. The runtime
 * bridge sends several writes per turn under a shared stage budget; a later
 * verdict leaves the fact unjudged ("unavailable"), never unwritten.
 */
export const MEMORY_LEARN_INLINE_JUDGMENT_MS = 6_000;

export const learn = authed.learn
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const now = new Date().toISOString();

		// Provenance: when this learn comes from a skill workflow (skill-runtime
		// sets X-Tedix-Skill-Run-Id), the run URI is the authoritative source.
		// It overrides input.source — including stub defaults like "session"
		// injected by the MCP `memory_learn` tool's staticParams — because a
		// workflow run is a stronger provenance anchor than any caller-supplied
		// label. The runId resolves back to the skill_runs row for ownership
		// and artifact lookup, so revoke can later cascade-delete facts whose
		// source matches this prefix.
		const skillRunId = context.headers.get("X-Tedix-Skill-Run-Id");
		const resolvedSource = skillRunId
			? `skill://runs/${skillRunId}`
			: (input.source ?? null);

		const { evidence: sourceEvidence, metadata: inputMetadata } =
			extractMemoryQualityEvidence(input.metadata, input.sourceEvidence);
		const forwardedTediId =
			getHeader(context, "x-tedix-auth-tedi-id") ??
			getHeader(context, "x-tedix-tedi-id");
		const memoryScope = resolveMemoryScope({
			memoryScope: input.memoryScope,
			tediId: input.tediId ?? context.tediId ?? forwardedTediId,
			metadata: inputMetadata ?? undefined,
		});
		const { tediId: factTediId, visibility } = resolveMemoryFactOwnership({
			memoryScope,
			inputTediId: input.tediId,
			contextTediId: context.tediId,
			forwardedTediId,
			visibility: input.visibility,
		});

		// Keep the stored content hash stable so existing facts still deduplicate
		// when the new fact has the same owner, scope, and visibility.
		const contentHash = await crypto.subtle
			.digest(
				"SHA-256",
				new TextEncoder().encode(input.content.trim().toLowerCase()),
			)
			.then((buf) =>
				[...new Uint8Array(buf)]
					.map((b) => b.toString(16).padStart(2, "0"))
					.join(""),
			);
		const existingByHash = await findFactBySourceHash(
			context.db,
			{ organizationId: orgId },
			contentHash,
			{ tediId: factTediId, memoryScope, visibility },
		);
		if (existingByHash) {
			// Exact duplicate — boost existing fact instead of creating a new one
			await recordFactVerification(
				context.db,
				{ organizationId: orgId },
				existingByHash.id,
				1.02,
			);
			const reprojection = reconcileCanonicalMemoryProjection(
				context.env.AGENT_MEMORY,
				{
					factId: existingByHash.id,
					orgId,
					tediId: existingByHash.tediId,
					memoryScope: existingByHash.memoryScope,
					usePolicy: existingByHash.usePolicy,
					reviewStatus: existingByHash.reviewStatus,
					archivedAt: existingByHash.archivedAt,
					validTo: existingByHash.validTo,
					content: existingByHash.content,
					summary: existingByHash.summary,
					factType: existingByHash.factType,
					confidence: existingByHash.confidence,
				},
			).catch((error) => {
				console.error("[memory.learn] duplicate reprojection failed", {
					orgId,
					factId: existingByHash.id,
					exception: safeExceptionTopology(error),
				});
			});
			if (context.waitUntil) context.waitUntil(reprojection);
			else await reprojection;
			return {
				fact: existingByHash,
				domain: {
					id: existingByHash.domainId,
				},
				edges: [],
				invalidated: [],
				deduplicated: true,
			};
		}

		// Create the canonical fact in D1 before any managed projection call.
		const factId = crypto.randomUUID();
		const usePolicy = resolveUsePolicy(
			{
				usePolicy: input.usePolicy,
				metadata: inputMetadata ?? undefined,
			},
			memoryScope,
		);
		const reviewStatus = resolveReviewStatus({
			reviewStatus: input.reviewStatus,
			metadata: inputMetadata ?? undefined,
			memoryScope,
			usePolicy,
		});
		const topicKey = deriveTopicKey(
			{
				topicKey: input.topicKey,
				metadata: inputMetadata ?? undefined,
			},
			orgId,
		);
		// Only the trusted runtime bridge supplies the turn the Observer saw: the
		// user turn, the assistant reply and content-free tool receipts. The
		// observer's generated fact never grounds itself. An absent/oversized
		// excerpt performs no paid call and makes no claim of semantic support.
		// This verdict can only restrict; it cannot grant any memory authority.
		// Enforce (the default) judges inline and restricts only an unsupported
		// fact; a failed or late judgment never blocks the write. Shadow judges
		// after the insert and only logs the verdict.
		const judgeMemoryQuality = (
			route: MemoryJudgmentRoute,
			signal?: AbortSignal,
		) =>
			evaluateMemoryQuality({
				fact: input.content,
				evidence: sourceEvidence,
				db: context.db,
				env: context.env,
				context: {
					organizationId: orgId,
					tediId: factTediId ?? undefined,
					runId: episodeTraceId(context.headers) ?? undefined,
				},
				route,
				...(signal ? { signal } : {}),
			});
		// The judgment overlaps the D1 admission reads below instead of
		// running before them, and is capped so the write keeps its latency.
		const memoryQualityWork = (async () => {
			const route =
				sourceEvidence.trim() &&
				shouldEvaluateAfterTurnMemory({
					source: resolvedSource ?? null,
					producer: inputMetadata?.producer,
					authType: context.authType,
					forwardedTediId: forwardedTediId ?? null,
				})
					? await resolveMemoryJudgmentRoute(context.db, orgId, "memoryQuality")
					: null;
			if (route?.mode !== "enforce") return { route, quality: null };
			const budget = new AbortController();
			const timer = setTimeout(
				() => budget.abort(),
				MEMORY_LEARN_INLINE_JUDGMENT_MS,
			);
			try {
				const verdict = await judgeMemoryQuality(route, budget.signal).catch(
					(error) => {
						console.warn("[memory.learn] memory quality judgment failed", {
							orgId,
							factId,
							exception: safeExceptionTopology(error),
						});
						return "unavailable" as const;
					},
				);
				return { route, quality: memoryQualityDisposition(verdict) };
			} finally {
				clearTimeout(timer);
			}
		})();
		memoryQualityWork.catch(() => {});
		// Graph-linkage admission gate: a candidate fact must dedupe/link
		// against existing facts/entities (explicit relatedTo edges, a stable
		// topic key, or a cheap same-domain token-overlap match) to enter at
		// normal confidence. Unlinked novel facts still enter, but as short-TTL
		// probation with capped confidence — enforced by AUTHENTICATED caller
		// class (any agent-authenticated write, plus afterTurn for every caller;
		// see shouldEnforceFactAdmission), never by caller-controlled payload
		// labels alone. Operators/API keys keep the labeled-producer behavior
		// and otherwise get the linkage stamp only. No embedding calls run on
		// this synchronous path; the deferred vector pass below upgrades
		// unlinked → linked when similarity finds neighbours.
		const [domain, supersessionTargets] = await Promise.all([
			getOrCreateDomain(context.db, { organizationId: orgId }, input.domain),
			topicKey
				? findCurrentFactsByTopicKey(
						context.db,
						{ organizationId: orgId },
						topicKey,
						{
							memoryScope,
						},
					)
				: [],
		]);
		const relatedFactCount = input.relatedTo?.length ?? 0;
		const similarSameDomainCount =
			relatedFactCount === 0 && !topicKey
				? await countLinkableSameDomainFacts(
						context.db,
						orgId,
						domain.id,
						input.content,
					)
				: 0;
		const { route: memoryQualityRoute, quality: memoryQuality } =
			await memoryQualityWork;
		const memoryEvidenceHash = memoryQuality
			? await memorySourceEvidenceHash(sourceEvidence)
			: null;
		const memoryUsePolicy = memoryQuality?.restrict
			? "do_not_inject_automatically"
			: usePolicy;
		const memoryReviewStatus = memoryQuality?.restrict
			? "restricted"
			: reviewStatus;
		const writeQuality = buildBrainWriteQualityEnvelope({
			content: input.content,
			domain: input.domain,
			confidence: input.confidence,
			priority: memoryScope === "graph" ? "background" : input.priority,
			source: resolvedSource,
			sourceSessionId: input.sourceSessionId ?? null,
			sourceUrl: input.sourceUrl ?? null,
			sourceHash: contentHash,
			metadata: inputMetadata,
		});
		const admission = evaluateFactAdmission(
			{
				relatedFactCount,
				topicKeyMatches: supersessionTargets.length,
				hasTopicKey: Boolean(topicKey),
				similarSameDomainCount,
			},
			{
				enforced: shouldEnforceFactAdmission(
					{
						authType: context.authType,
						contextTediId: context.tediId ?? null,
						forwardedTediId: forwardedTediId ?? null,
					},
					writeQuality.sourceKind,
				),
				now,
			},
		);
		const admittedConfidence =
			admission.confidenceCeiling !== null
				? Math.min(writeQuality.confidenceApplied, admission.confidenceCeiling)
				: writeQuality.confidenceApplied;
		const qualityConfidence = memoryQuality?.restrict
			? Math.min(admittedConfidence, 0.55)
			: admittedConfidence;
		const metadata = mergeBrainWriteMetadata(
			{
				...inputMetadata,
				...(inputMetadata?.producer === "afterTurn" ||
				resolvedSource?.startsWith("observation://")
					? {
							verifyBeforeUse: observationNeedsVerification({
								type: input.factType,
								content: input.content,
								...(typeof inputMetadata?.verifyBeforeUse === "boolean"
									? { verifyBeforeUse: inputMetadata.verifyBeforeUse }
									: {}),
							}),
							observedAt: inputMetadata?.observedAt ?? now,
						}
					: {}),
				...(topicKey
					? {
							topicKey,
						}
					: {}),
				memoryScope,
				usePolicy: memoryUsePolicy,
				reviewStatus: memoryReviewStatus,
				...(memoryQuality
					? {
							memoryQuality: {
								...memoryQuality.quality,
								sourceEvidenceSha256: memoryEvidenceHash,
							},
						}
					: {}),
				brainAdmission: admission,
			},
			writeQuality,
		);
		const memory = organizationMemoryWriter(context, "memory_graph_learn");
		const fact = await memory.create({
			id: factId,
			organizationId: orgId,
			tediId: factTediId,
			domainId: domain.id,
			content: input.content,
			summary: input.summary ?? null,
			factType: input.factType,
			confidence: qualityConfidence,
			validTo: null,
			archivedAt: null,
			priority: writeQuality.priorityApplied,
			status: "probation",
			validFrom: now,
			source: resolvedSource,
			sourceSessionId: input.sourceSessionId ?? null,
			sourceUrl: input.sourceUrl ?? null,
			sourceHash: contentHash,
			topicKey,
			memoryScope,
			usePolicy: memoryUsePolicy,
			reviewStatus: memoryReviewStatus,
			metadata: toJsonRecord(metadata),
			visibility,
			accessCount: 0,
		});
		if (memoryQualityRoute?.mode === "shadow") {
			const shadowJudgment = judgeMemoryQuality(memoryQualityRoute)
				.then((verdict) =>
					console.info("[memory.learn] memory quality shadow verdict", {
						orgId,
						factId,
						verdict,
						wouldRestrict: memoryQualityDisposition(verdict).restrict,
						model: memoryQualityRoute.model,
					}),
				)
				.catch((error) =>
					console.warn("[memory.learn] memory quality shadow judgment failed", {
						orgId,
						factId,
						exception: safeExceptionTopology(error),
					}),
				);
			if (context.waitUntil) context.waitUntil(shadowJudgment);
			else await shadowJudgment;
		}

		// Cognitive-event bridge — put the new memory fact on the runtime
		// spine so a decision episode can show what the tedi learned. Tedi-scoped
		// facts only (org-level facts have no tediId).
		if (factTediId) {
			const episodeTrace = episodeTraceId(context.headers);
			const observedTediId = factTediId;
			context.waitUntil?.(
				resolveTediRuntimeBackend(context, observedTediId)
					.then((runtimeBackend) =>
						insertRuntimeEvent(context, {
							organizationId: orgId,
							tediId: observedTediId,
							kind: "memory.observed",
							runtimeBackend,
							...(episodeTrace
								? {
										runtimeMetadata: {
											traceId: episodeTrace,
										},
									}
								: {}),
							payload: {
								factId,
								factType: input.factType,
								domainId: domain.id,
								confidence: qualityConfidence,
							},
							createdAt: now,
						}),
					)
					.catch((err) =>
						console.warn("[CognitiveBridge] memory.observed emit failed", {
							exception: safeExceptionTopology(err),
						}),
					),
			);
		}

		// Create edges synchronously (D1 only, fast)
		//
		// `rel.factId` is raw caller input and every READ above is org-bound, so
		// this write was the one unbound path: an edge could be pointed at any
		// organization's fact, grafting a foreign node into this org's graph (and
		// exposing it to traversal/visualisation, which follow edges). Resolve the
		// targets under the caller's org first and reject anything that does not
		// belong — one batched read rather than a per-edge round trip.
		const edges = [];
		if (input.relatedTo?.length) {
			const targetIds = [...new Set(input.relatedTo.map((rel) => rel.factId))];
			const reachable = new Set(
				(await getFactsByIds(context.db, { organizationId: orgId }, targetIds))
					.filter((fact) => fact.organizationId === orgId)
					.map((fact) => fact.id),
			);
			const foreign = targetIds.filter((id) => !reachable.has(id));
			if (foreign.length > 0) {
				throw createError(
					ErrorCodes.NOT_FOUND,
					`Related fact not found: ${foreign.join(", ")}`,
				);
			}
		}
		if (input.relatedTo) {
			for (const rel of input.relatedTo) {
				const edge = await createEdge(
					context.db,
					{ organizationId: orgId },
					{
						id: crypto.randomUUID(),
						sourceFactId: factId,
						targetFactId: rel.factId,
						relationType: rel.relationType,
						strength: 0.8,
						context: rel.context ?? null,
					},
				);
				edges.push(edge);
			}
		}
		const invalidated: Array<{
			factId: string;
			summary: string | null;
		}> = [];
		if (topicKey) {
			// Supersession targets were prefetched for the admission gate above
			// (before this fact existed, so no self-filter is needed).
			for (const existingFact of supersessionTargets) {
				await memory.update(
					existingFact,
					{
						validTo: new Date().toISOString(),
						reviewStatus: "superseded",
						metadata: {
							...existingFact.metadata,
							invalidationReason: `Superseded by ${factId} for topic ${topicKey}`,
						},
					},
					"supersede",
				);
				const supersedesEdge = await createEdge(
					context.db,
					{ organizationId: orgId },
					{
						id: crypto.randomUUID(),
						sourceFactId: factId,
						targetFactId: existingFact.id,
						relationType: "supersedes",
						strength: 1,
						context: `Topic-key supersession: ${topicKey}`,
					},
				);
				edges.push(supersedesEdge);
				invalidated.push({
					factId: existingFact.id,
					summary: existingFact.summary,
				});
			}
		}

		// Exact source hashes and topic keys own canonical deduplication. Agent
		// Memory recall is untrusted and never mutates D1 lifecycle state.
		const projectionWork = (async () => {
			for (const existingFact of supersessionTargets) {
				await deleteCanonicalMemoryProjection(
					context.env.AGENT_MEMORY,
					agentMemoryProjectionProfileNames({
						orgId,
						tediId: existingFact.tediId,
						memoryScope: existingFact.memoryScope,
					}),
					existingFact.id,
					orgId,
				);
			}
			await reconcileCanonicalMemoryProjection(context.env.AGENT_MEMORY, {
				factId,
				orgId,
				tediId: factTediId,
				memoryScope,
				usePolicy: memoryUsePolicy,
				reviewStatus: memoryReviewStatus,
				archivedAt: fact.archivedAt,
				validTo: fact.validTo,
				content: fact.content,
				summary: fact.summary,
				factType: fact.factType,
				confidence: fact.confidence,
			});
		})();
		const loggedProjection = projectionWork.catch((error) => {
			console.error("[memory.learn] Agent Memory projection failed", {
				orgId,
				factId,
				exception: safeExceptionTopology(error),
			});
		});
		if (context.waitUntil) context.waitUntil(loggedProjection);
		else await loggedProjection;
		// Advance expertise in the background. D1 triggers project the
		// resulting expertise row through the durable outbox.
		if (factTediId) {
			const expertiseWork = (async () => {
				try {
					await noteFactLearned(
						context.db,
						{ organizationId: orgId },
						factTediId,
						domain.id,
						fact.confidence,
					);
				} catch (e) {
					console.warn("[MemoryGraph] Expertise recalculation failed", {
						exception: safeExceptionTopology(e),
					});
				}
			})();
			if (context.waitUntil) {
				context.waitUntil(expertiseWork);
			}
		}
		return {
			fact,
			edges,
			embeddingId: null,
			invalidated: invalidated.length > 0 ? invalidated : undefined,
		};
	});

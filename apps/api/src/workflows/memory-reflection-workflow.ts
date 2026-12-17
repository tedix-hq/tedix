import { backgroundOrganizationMemoryRecorder } from "../services/organization-memory-binding";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { coreDb } from "@tedix/db/core-store/scope";
import { organizationModelEnv } from "../services/unrouted-model-egress";
import { withCoreStoreSteps } from "./core-store-step";
import { distillTediCapabilities } from "./tedi-capability-distillation";
import { consolidateMemory } from "@tedix/db/queries/memory-graph/observations";
/**
 * Memory Reflection Workflow
 *
 * Cloudflare Workflow that periodically reviews tedi memory:
 * 1. Preserve exact source/topic identity as the canonical D1 dedup boundary
 * 2. Usage-reinforced confidence decay (frequently-used facts decay slower)
 * 3. Archive low-confidence facts to cold storage
 * 4. Auto-connect related facts via edge creation
 * 5. Promote validated probation facts to active status
 * 6. Expire stale probation facts never accessed within 7 days
 * 7. Let D1 triggers enqueue projection outbox changes for the durable drain
 * 8. Generate a reflection summary
 *
 * Triggered by:
 * - Nightly organization enrichment (04:10 UTC)
 * - Manual via memory_reflect MCP tool
 * - A runtime context.compacted event, unless its recent fact window is backed off
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import { type DbClient } from "@tedix/db/client";
import { autoLinkFactsWithJev } from "../services/jev-graph-auto-linking";
import {
	createEdge,
	getEdgesForFact,
} from "@tedix/db/queries/memory-graph/edges";
import {
	archiveLowConfidence,
	decayConfidence,
	expireProbation,
	promoteFromProbation,
} from "@tedix/db/queries/memory-graph/fact-lifecycle";
import { unusedReportNote } from "@tedix/db/queries/read-marks";
import { searchFacts } from "@tedix/db/queries/memory-graph/fact-search";
import { getFactById } from "@tedix/db/queries/memory-graph/facts";
import { mineHomeOperatorDecisions } from "../services/home-reflection-producer";
import { mineLearningFeed } from "../services/learning-feed-miner";
import { clefLessonRouter } from "../services/learning-feed-routing";
import { gradeRecentKernelRoutes } from "../services/kernel-route-eval";
import { retireIneffectiveLessons } from "../services/lesson-effectiveness";
import {
	modelLessonDistiller,
	LEARNING_MODEL_SURFACES,
} from "../services/lesson-distiller";
import {
	distillOwnerIncrementally,
	distillPersonalLessons,
} from "../services/lesson-map-reduce";
import { assessDelegatedAnswerCriteriaWithJev } from "../rpc/routers/kernel/jev-goal-assessment";
import { reconcileCanonicalMemoryProjection } from "../integrations/cloudflare/agent-memory";
import { reconcileTaskMemory } from "../services/task-memory-state";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	RECENT_REFLECTION_FACT_LIMIT,
	recordUnchangedReflection,
} from "../services/compaction-reflection";

interface ReflectionParams {
	organizationId: string;
	tediId?: string;
	/**
	 * `lessons`: only distil each person's decision history into lessons.
	 * `lessons-incremental`: only `ownerUserId`'s lessons, from their current
	 * lessons and the decisions since (a new decision, within a minute or two).
	 */
	scope: "full" | "recent" | "domain" | "lessons" | "lessons-incremental";
	ownerUserId?: string;
	domain?: string;
}

/** The lesson distillation runs as its own instance (fresh invocation budget). */
export async function lessonDistillationInstanceId(
	parentInstanceId: string,
): Promise<string> {
	const childId = `${parentInstanceId}-lessons`;
	if (childId.length <= 100) return childId;

	// Compaction reflections can use all 100 characters. Hash the whole
	// parent ID so the child stays distinct from the parent and sibling runs.
	return `lessons-from-reflection-${await sha256Hex(parentInstanceId)}`;
}

interface ReflectionResult {
	factsReviewed: number;
	duplicatesFound: number;
	duplicatesMerged: number;
	edgesCreated: number;
	autoLinkEdgesCreated: number;
	autoLinkDomainsScanned: number;
	factsArchived: number;
	confidenceUpdated: number;
	probationPromoted: number;
	probationExpired: number;
	graphAlgorithmsRun: number;
	homeDecisionFactsWritten: number;
	learningFeedFactsWritten: number;
	learningFeedProposalsCreated: number;
	kernelRouteEvalGraded: number;
	tediCapabilitiesDistilled: number;
	transitions: ConsolidationTransitions;
	summary: string;
}

/**
 * Consolidation state-transition quota: every brain-reflection run must
 * report the fact state transitions it performed. A run that only appends
 * facts is a failed consolidation — zero transitions logs a visible warning
 * (never fatal) so `get_flywheel_producer_quality`/operators can see a consolidation tier
 * that churns without disposing.
 */
export interface ConsolidationTransitions {
	/** Probation facts promoted to active. */
	promoted: number;
	/**
	 * Facts demoted a tier. No discrete demotion operator exists yet —
	 * `decayConfidence` is continuous, not a state transition — so this is 0
	 * until one ships; kept in the contract so the quota shape is stable.
	 */
	demoted: number;
	/** Near-duplicates merged (loser invalidated with a supersedes edge). */
	merged: number;
	/** Low-confidence archives + expired probation facts. */
	archived: number;
	total: number;
}

/** Pure transitions rollup — exported for unit tests. */
function summarizeConsolidationTransitions(input: {
	probationPromoted: number;
	duplicatesMerged: number;
	factsArchived: number;
	probationExpired: number;
	demoted?: number;
}): ConsolidationTransitions {
	const promoted = Math.max(input.probationPromoted, 0);
	const demoted = Math.max(input.demoted ?? 0, 0);
	const merged = Math.max(input.duplicatesMerged, 0);
	const archived =
		Math.max(input.factsArchived, 0) + Math.max(input.probationExpired, 0);
	return {
		promoted,
		demoted,
		merged,
		archived,
		total: promoted + demoted + merged + archived,
	};
}

/** Canonical edge cap; paid pair judgments have their own smaller service budget. */
const AUTO_LINK_MAX_EDGES_PER_RUN = 50;

/** Keep semantic linking inside the same finite reflection selection. */
export function reflectionAutoLinkScope(
	organizationId: string,
	tediId: string | undefined,
	facts: readonly { id: string }[],
) {
	return {
		organizationId,
		tediId,
		factIds: facts.slice(0, 80).map((fact) => fact.id),
	};
}

/** Optional graph enrichment must not abort lifecycle maintenance or replay paid judgments. */
async function runOptionalGraphLinking(
	run: () => ReturnType<typeof autoLinkFactsWithJev>,
) {
	try {
		return { ...(await run()), failed: false };
	} catch {
		// Prior pairs may already have persisted. Zero counters below are not a claim
		// that nothing happened; the failure flag makes partial counts unavailable.
		console.warn(
			"[Reflection] graph linking interrupted; continuing lifecycle maintenance; partial counts unavailable",
		);
		return {
			proposals: [],
			edgesCreated: 0,
			judgments: 0,
			domainsScanned: 0,
			failed: true,
		};
	}
}

/**
 * Per-domain sample size for the duplicate-detection step. The previous value
 * (20) was effectively a no-op for orgs with thousands of facts. `searchFacts`
 * already orders by `confidence DESC, lastAccessedAt DESC, createdAt DESC`,
 * so doubling the cap surfaces the most relevant facts first while keeping the
 * reflection work bounded and retry-safe.
 */

/**
 * Wall-clock budget for the sequential duplicate scan, held well under the
 * step's 3-minute timeout so the step always RETURNS (with partial results)
 * instead of erroring and discarding every successful step above it.
 */

/** Each durable retry uses current canonical state, never the collected snapshot. */
export async function reconcileReflectedMemory(input: {
	step: WorkflowStep;
	db: DbClient;
	binding: CloudflareEnv["AGENT_MEMORY"];
	organizationId: string;
	factIds: readonly string[];
}): Promise<void> {
	for (const factId of input.factIds) {
		await input.step.do(
			`reconcile-agent-memory:${factId}`,
			{ retries: { limit: 3, delay: "5 seconds" }, timeout: "2 minutes" },
			async () => {
				const fact = await getFactById(
					input.db,
					{ organizationId: input.organizationId },
					factId,
				);
				if (!fact || fact.organizationId !== input.organizationId) {
					return { skipped: true };
				}
				await reconcileCanonicalMemoryProjection(input.binding, {
					factId: fact.id,
					orgId: fact.organizationId,
					tediId: fact.tediId,
					memoryScope: fact.memoryScope,
					usePolicy: fact.usePolicy,
					reviewStatus: fact.reviewStatus,
					archivedAt: fact.archivedAt,
					validTo: fact.validTo,
					content: fact.content,
					summary: fact.summary,
					factType: fact.factType,
					confidence: fact.confidence,
				});
				return { skipped: false };
			},
		);
	}
}

export class MemoryReflectionWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	ReflectionParams
> {
	async run(event: WorkflowEvent<ReflectionParams>, step: WorkflowStep) {
		step = withCoreStoreSteps(this.env, step);
		const { organizationId, tediId, scope, ownerUserId } = event.payload;
		const db = coreDb(this.env);
		const steps = <T>(
			name: string,
			config: WorkflowStepConfig,
			body: () => Promise<T>,
		) =>
			// Every step result is plain JSON by construction.
			step.do(name, config, body as () => Promise<never>) as Promise<T>;

		// One person's new decisions -> their lessons, built on the current
		// ones; the whole history when there is nothing to build on.
		if (scope === "lessons-incremental" && ownerUserId) {
			const result = await distillOwnerIncrementally(
				steps,
				db,
				this.env,
				organizationId,
				ownerUserId,
			);
			if (result.status !== "full") return result;
			return distillPersonalLessons(
				steps,
				db,
				this.env,
				organizationId,
				ownerUserId,
			);
		}

		// Each person's whole decision history -> lessons, one step per chunk
		// (see lesson-map-reduce.ts). Its own instance, dispatched below and by
		// `mine_agent_session_lessons`.
		if (scope === "lessons")
			return distillPersonalLessons(steps, db, this.env, organizationId);

		// Step 1: Collect recent facts to review
		const facts = await step.do(
			"collect-facts",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				const params: Parameters<typeof searchFacts>[1] = {
					organizationId,
					limit: scope === "full" ? 500 : RECENT_REFLECTION_FACT_LIMIT,
				};
				if (tediId) params.tediId = tediId;
				const candidates = await searchFacts(db, params);
				await reconcileTaskMemory(db, organizationId, candidates);
				const results = await searchFacts(db, params);
				// Serialize for workflow step storage
				return JSON.parse(JSON.stringify(results)) as Array<{
					id: string;
					content: string;
					summary: string | null;
					factType: string;
					confidence: number;
					organizationId: string;
					tediId: string | null;
					memoryScope: string | null;
					usePolicy: string | null;
					reviewStatus: string | null;
				}>;
			},
		);

		// Step 1b: Distill per-tedi evidence-learned capability descriptions
		// (capability flywheel). Runs EARLY deliberately: the Workflows engine
		// executes consecutive fast steps in ONE Worker invocation, and the heavy
		// steps below (vector dedup, graph sync, route grading) exhaust that
		// invocation's subrequest budget — placed after them, this step's LLM
		// fetches die instantly with "Too many subrequests" (a durable 1-minute
		// sleep does not force a fresh invocation).
		// Consequence: distillation reads the `tsel:` rows graded on PREVIOUS
		// runs, so profiles trail grading by at most one reflection cycle —
		// acceptable for a learning signal. Fail-soft: any error degrades to
		// {written: 0} and never fails the reflection; the trace string lands in
		// the durable step output so a 0-written night is diagnosable from
		// `wrangler workflows instances describe` alone.
		const tediCapabilityDistillResult = await step.do(
			"distill-tedi-capabilities",
			{ retries: { limit: 1, delay: "5 seconds" }, timeout: "3 minutes" },
			async () => {
				try {
					return await distillTediCapabilities(this.env, db, organizationId);
				} catch (e) {
					console.error(
						"[CapabilityFlywheel] distill-tedi-capabilities failed",
						{ exception: safeExceptionTopology(e) },
					);
					return { written: 0, trace: `error: ${String(e).slice(0, 300)}` };
				}
			},
		);
		const tediCapabilitiesDistilled = tediCapabilityDistillResult.written;
		// Exact source/topic identity is the canonical D1 deduplication boundary.
		// Cloudflare Agent Memory is a semantic recall projection; its generated
		// answers never mutate or merge canonical facts.
		const duplicates: Array<{
			factId: string;
			similarTo: string;
			score: number;
		}> = [];
		const duplicatesMerged = 0;
		// Step 3: Create edges for discovered relationships
		// Idempotent: skips edges that already exist via getEdgesForFact check.
		const edgesCreated = await step.do(
			"create-edges",
			{ retries: { limit: 2, delay: "3 seconds" }, timeout: "1 minute" },
			async () => {
				let created = 0;
				for (const dup of duplicates) {
					try {
						// Check if edge already exists
						const existing = await getEdgesForFact(
							db,
							{ organizationId },
							dup.factId,
						);
						const alreadyLinked = existing.some(
							(e: { sourceFactId: string; targetFactId: string }) =>
								(e.sourceFactId === dup.factId &&
									e.targetFactId === dup.similarTo) ||
								(e.targetFactId === dup.factId &&
									e.sourceFactId === dup.similarTo),
						);

						if (!alreadyLinked) {
							await createEdge(
								db,
								{ organizationId },
								{
									id: crypto.randomUUID(),
									sourceFactId: dup.factId,
									targetFactId: dup.similarTo,
									relationType: "related_to",
									strength: dup.score,
									context:
										"Auto-discovered via vector similarity during reflection",
								},
							);
							created++;
						}
					} catch {
						// Edge creation can fail on unique constraint, continue
					}
				}
				return created;
			},
		);

		// Step3b: bounded API-owned semantic proposals; lifecycle state is never changed here.
		const autoLinkResult = await step.do(
			"auto-link-domains",
			{ retries: { limit: 0, delay: "5 seconds" }, timeout: "2 minutes" },
			async () =>
				runOptionalGraphLinking(() =>
					autoLinkFactsWithJev({
						db,
						env: this.env,
						context: {
							organizationId,
							tediId,
							runId: event.instanceId,
							sessionKey: `reflection:${event.instanceId}`,
						},
						scope: reflectionAutoLinkScope(organizationId, tediId, facts),
						maxEdges: AUTO_LINK_MAX_EDGES_PER_RUN,
					}),
				),
		);

		// Step 4: Decay confidence in bounded chunks (idempotent over short windows)
		const confidenceUpdated = await step.do(
			"decay-confidence",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				await decayConfidence(
					db,
					{ organizationId: organizationId },
					0.995,
					0.1,
				);
				return facts.length;
			},
		);

		// Step 5: Archive low-confidence canonical facts
		// Idempotent: re-archiving already-archived facts is a no-op.
		const archiveResult = await step.do(
			"archive-stale",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				return archiveLowConfidence(
					db,
					{ organizationId: organizationId },
					0.15,
					undefined,
					backgroundOrganizationMemoryRecorder(
						db,
						"memory-reflection-workflow:archiveLowConfidence",
						"archive",
					),
				);
			},
		);

		// Step 6: Promote validated probation facts to active
		const probationPromoted = await step.do(
			"promote-probation",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				return promoteFromProbation(
					db,
					{ organizationId: organizationId },
					1,
					backgroundOrganizationMemoryRecorder(
						db,
						"memory-reflection-workflow:promoteFromProbation",
						"promote",
					),
				);
			},
		);

		// Step 6b: Expire stale probation facts (never accessed within 7 days)
		const probationExpireResult = await step.do(
			"expire-probation",
			{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				return expireProbation(
					db,
					{ organizationId: organizationId },
					7,
					backgroundOrganizationMemoryRecorder(
						db,
						"memory-reflection-workflow:expireProbation",
						"expire",
					),
				);
			},
		);

		await step.do(
			"consolidate-observations",
			{ retries: { limit: 2, delay: "5 seconds" }, timeout: "2 minutes" },
			() =>
				consolidateMemory(db, { organizationId: organizationId }, { tediId }),
		);

		// Step 6c: checkpoint each fact independently so one failed projection
		// does not replay successful writes. Each retry reads current D1 lifecycle.
		await reconcileReflectedMemory({
			step,
			db,
			binding: this.env.AGENT_MEMORY,
			organizationId,
			factIds: facts.map((fact) => fact.id),
		});

		// Graph projection and GDS refresh moved to GraphProjectionDrainWorkflow.
		// Reflection mutates canonical D1 only; the transactional outbox captures
		// those changes. Keeping the old offset replay or independent GDS run here
		// would bypass the readiness watermark and reintroduce stale writes.
		const graphSynced = 0;
		const graphAlgorithmsRun = 0;

		// Step 9: Mine explicit operator decisions from Home conversation
		const homeDecisionFactsWritten = await step.do(
			"mine-home-decisions",
			{ retries: { limit: 1, delay: "5 seconds" }, timeout: "1 minute" },
			async () => {
				try {
					const result = await mineHomeOperatorDecisions(db, {
						orgId: organizationId,
					});
					if (result.budgetHit) {
						console.warn(
							`[HomeReflection] Budget cap hit for org ${organizationId}: ${result.factsWritten} written, ${result.factsSkipped} skipped`,
						);
					}
					return result.factsWritten;
				} catch (e) {
					console.error("[HomeReflection] mine-home-decisions failed", {
						exception: safeExceptionTopology(e),
					});
					return 0;
				}
			},
		);

		// Step 9b: Learning feed — user decisions from agent sessions become
		// review-pending lessons; repeated agent fixes become improvement
		// proposals. Fail-soft: never fails the reflection.
		const learningFeed = await step.do(
			"mine-learning-feed",
			{ retries: { limit: 1, delay: "5 seconds" }, timeout: "1 minute" },
			async () => {
				try {
					return await mineLearningFeed(db, {
						orgId: organizationId,
						route: clefLessonRouter(
							organizationModelEnv(this.env, db, organizationId, {
								billWorkersAiSurface: LEARNING_MODEL_SURFACES,
							}),
						),
						distill: modelLessonDistiller(
							organizationModelEnv(this.env, db, organizationId, {
								billWorkersAiSurface: LEARNING_MODEL_SURFACES,
							}),
						),
					});
				} catch (e) {
					console.error("[LearningFeed] mine-learning-feed failed", {
						exception: safeExceptionTopology(e),
					});
					return null;
				}
			},
		);
		const learningFeedFactsWritten = learningFeed?.factsWritten ?? 0;

		// Step 9b': learned lessons that do not reduce repeated corrections
		// (delivered vs holdout sessions) lose confidence, then are archived.
		// Fail-soft: never fails the reflection.
		await step.do(
			"retire-ineffective-lessons",
			{ retries: { limit: 1, delay: "5 seconds" }, timeout: "1 minute" },
			async () => {
				try {
					return await retireIneffectiveLessons(db, {
						orgId: organizationId,
					});
				} catch (e) {
					console.error("[LearningFeed] retire-ineffective-lessons failed", {
						exception: safeExceptionTopology(e),
					});
					return null;
				}
			},
		);

		// Step 9c: distil each person's whole decision history into lessons,
		// as its own instance so its many model calls get a fresh budget.
		await step.do(
			"dispatch-lesson-distillation",
			{ retries: { limit: 1, delay: "5 seconds" }, timeout: "30 seconds" },
			async () => {
				try {
					await this.env.MEMORY_REFLECTION_WORKFLOW.create({
						id: await lessonDistillationInstanceId(event.instanceId),
						params: { organizationId, scope: "lessons" as const },
					});
					return true;
				} catch (e) {
					console.error("[LearningFeed] lesson distillation dispatch failed", {
						exception: safeExceptionTopology(e),
					});
					return false;
				}
			},
		);
		const learningFeedProposalsCreated = learningFeed?.proposalsCreated ?? 0;

		// Step 10: Grade recent kernel route decisions and persist eval results
		const kernelRouteEvalGraded = await step.do(
			"grade-kernel-routes",
			{ retries: { limit: 1, delay: "5 seconds" }, timeout: "1 minute" },
			async () => {
				try {
					const result = await gradeRecentKernelRoutes(db, {
						orgId: organizationId,
						assessAnswerCriteria: ({ runId, criteria, childEvidence }) =>
							assessDelegatedAnswerCriteriaWithJev({
								db,
								env: this.env,
								context: { organizationId },
								runId,
								criteria,
								childEvidence,
							}),
					});
					return result.runsGraded;
				} catch (e) {
					console.error("[KernelRouteEval] grade-kernel-routes failed", {
						exception: safeExceptionTopology(e),
					});
					return 0;
				}
			},
		);

		// Step 11: Generate summary
		const factsCount = facts?.length ?? 0;
		const dupsCount = duplicates?.length ?? 0;
		const factsArchived = archiveResult.count;
		const graphNote =
			graphSynced > 0 ? ` Synced ${graphSynced} facts to graph DB.` : "";
		const algoNote =
			graphAlgorithmsRun > 0
				? ` Ran ${graphAlgorithmsRun} graph algorithm steps.`
				: "";
		const probationNote =
			probationPromoted > 0 || probationExpireResult.count > 0
				? ` Probation: promoted ${probationPromoted}, expired ${probationExpireResult.count}.`
				: "";
		const mergeNote =
			duplicatesMerged > 0
				? ` Merged ${duplicatesMerged} near-duplicate facts.`
				: "";
		const autoLinkNote = autoLinkResult.failed
			? " Automatic graph linking interrupted; partial edge counts unavailable."
			: autoLinkResult.edgesCreated > 0
				? ` Auto-linked ${autoLinkResult.edgesCreated} edges across ${autoLinkResult.domainsScanned} domains.`
				: autoLinkResult.proposals.length > 0
					? ` Graph linking in shadow: ${autoLinkResult.proposals.length} proposed edges recorded, not applied.`
					: "";
		const homeNote =
			homeDecisionFactsWritten > 0
				? ` Mined ${homeDecisionFactsWritten} Home operator decision fact${homeDecisionFactsWritten === 1 ? "" : "s"}.`
				: "";
		const learningFeedNote =
			learningFeedFactsWritten + learningFeedProposalsCreated > 0
				? ` Learning feed: ${learningFeedFactsWritten} pending lesson${learningFeedFactsWritten === 1 ? "" : "s"}, ${learningFeedProposalsCreated} mistake proposal${learningFeedProposalsCreated === 1 ? "" : "s"}.`
				: "";
		const kernelRouteEvalNote =
			kernelRouteEvalGraded > 0
				? ` Graded ${kernelRouteEvalGraded} kernel route decision${kernelRouteEvalGraded === 1 ? "" : "s"}.`
				: "";
		const capabilityNote =
			tediCapabilitiesDistilled > 0
				? ` Distilled ${tediCapabilitiesDistilled} tedi capability profile${tediCapabilitiesDistilled === 1 ? "" : "s"}.`
				: "";
		// Confidence decay and probation expiry judge "unused" from access
		// counts, not reads — the summary must say so.
		const readTrackingNote = ` ${unusedReportNote(
			"probation expiry 7-day no-access window; confidence decay 7-day no-access window",
		)}`;

		// Consolidation state-transition quota: a reflection run that only
		// appends facts is a failed consolidation. Visible warning, never fatal.
		const transitions = summarizeConsolidationTransitions({
			probationPromoted,
			duplicatesMerged,
			factsArchived,
			probationExpired: probationExpireResult.count,
		});
		if (transitions.total === 0) {
			if (scope === "recent" && tediId) {
				await step.do("record-unchanged-reflection", async () => {
					await recordUnchangedReflection(
						db,
						organizationId,
						tediId,
						event.timestamp,
						facts,
					);
				});
			}
			console.warn(
				`[Reflection] consolidation produced no state transitions (org ${organizationId}): ${factsCount} facts reviewed, 0 promoted/demoted/merged/archived — a run that only appends facts fails the WS4 quota`,
			);
		}
		const transitionsNote = ` Transitions: promoted ${transitions.promoted}, demoted ${transitions.demoted}, merged ${transitions.merged}, archived ${transitions.archived}${transitions.total === 0 ? " — NO STATE TRANSITIONS (WS4 quota warning)" : ""}.`;

		const result: ReflectionResult = {
			factsReviewed: factsCount,
			duplicatesFound: dupsCount,
			duplicatesMerged,
			edgesCreated,
			autoLinkEdgesCreated: autoLinkResult.edgesCreated,
			autoLinkDomainsScanned: autoLinkResult.domainsScanned,
			factsArchived,
			confidenceUpdated,
			probationPromoted,
			probationExpired: probationExpireResult.count,
			graphAlgorithmsRun,
			homeDecisionFactsWritten,
			learningFeedFactsWritten,
			learningFeedProposalsCreated,
			kernelRouteEvalGraded,
			tediCapabilitiesDistilled,
			transitions,
			summary: `Reflection complete. Reviewed ${factsCount} facts. Found ${dupsCount} similar pairs, created ${edgesCreated} new edges.${mergeNote}${autoLinkNote} Decayed confidence on ${confidenceUpdated} facts. Archived ${factsArchived} low-confidence facts.${probationNote}${transitionsNote}${graphNote}${algoNote}${homeNote}${learningFeedNote}${kernelRouteEvalNote}${capabilityNote}${readTrackingNote}`,
		};

		return result;
	}
}

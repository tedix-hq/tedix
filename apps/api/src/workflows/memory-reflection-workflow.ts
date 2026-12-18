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
import { coreDb } from "@tedix/db/core-store/scope";
import { unusedReportNote } from "@tedix/db/queries/read-marks";
import { searchFacts } from "@tedix/db/queries/memory-graph/fact-search";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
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
import { reconcileTaskMemory } from "../services/task-memory-state";
import { organizationModelEnv } from "../services/unrouted-model-egress";
import {
	RECENT_REFLECTION_FACT_LIMIT,
	recordUnchangedReflection,
} from "../services/compaction-reflection";
import { withCoreStoreSteps } from "./core-store-step";
import {
	consolidateReflectedFacts,
	summarizeConsolidationTransitions,
	type ConsolidationTransitions,
} from "./memory-reflection-consolidation";
import { linkReflectedFacts } from "./memory-reflection-graph-linking";
import { dispatchLessonDistillation } from "./memory-reflection-lessons";
import { reconcileReflectedMemory } from "./memory-reflection-projection";
import { distillTediCapabilities } from "./tedi-capability-distillation";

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
		if (scope === "lessons-incremental") {
			if (!ownerUserId) return { status: "skipped", reason: "missing_owner" };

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
		const duplicatesMerged = 0;

		const autoLinkResult = await linkReflectedFacts({
			step,
			db,
			env: this.env,
			organizationId,
			tediId,
			instanceId: event.instanceId,
			facts,
		});

		const {
			confidenceUpdated,
			factsArchived,
			probationPromoted,
			probationExpired,
		} = await consolidateReflectedFacts(step, db, organizationId, tediId);

		// Checkpoint each fact independently so one failed projection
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
		await dispatchLessonDistillation(
			step,
			this.env.MEMORY_REFLECTION_WORKFLOW,
			organizationId,
			event.instanceId,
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
		const graphNote =
			graphSynced > 0 ? ` Synced ${graphSynced} facts to graph DB.` : "";
		const algoNote =
			graphAlgorithmsRun > 0
				? ` Ran ${graphAlgorithmsRun} graph algorithm steps.`
				: "";
		const probationNote =
			probationPromoted > 0 || probationExpired > 0
				? ` Probation: promoted ${probationPromoted}, expired ${probationExpired}.`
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
			probationExpired,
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
			duplicatesFound: 0,
			duplicatesMerged,
			edgesCreated: 0,
			autoLinkEdgesCreated: autoLinkResult.edgesCreated,
			autoLinkDomainsScanned: autoLinkResult.domainsScanned,
			factsArchived,
			confidenceUpdated,
			probationPromoted,
			probationExpired,
			graphAlgorithmsRun,
			homeDecisionFactsWritten,
			learningFeedFactsWritten,
			learningFeedProposalsCreated,
			kernelRouteEvalGraded,
			tediCapabilitiesDistilled,
			transitions,
			summary: `Reflection complete. Reviewed ${factsCount} facts.${autoLinkNote} Decayed confidence on ${confidenceUpdated} facts. Archived ${factsArchived} low-confidence facts.${probationNote}${transitionsNote}${graphNote}${algoNote}${homeNote}${learningFeedNote}${kernelRouteEvalNote}${capabilityNote}${readTrackingNote}`,
		};

		return result;
	}
}

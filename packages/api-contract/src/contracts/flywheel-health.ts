import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Flywheel Health Contract
 * oRPC contract for the cognitive flywheel dashboard.
 *
 * Aggregates timestamps from rationale records, telemetry, memory facts,
 * and muscle memory to power the "is the flywheel spinning?" pulse widget.
 * Also provides fact lifecycle distribution for the lifecycle chart.
 */

import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	CronExecutionSchema,
	RecordCronExecutionInputSchema,
} from "../schemas/cron-execution";
import {
	FactLifecycleSchema,
	FlywheelPulseSchema,
	OrphanRunHealthSchema,
} from "../schemas/flywheel-overview";
import {
	BrainProducerQualitySchema,
	DecisionEpisodeQualitySchema,
	DecisionEpisodeSchema,
	FlywheelWindowInputSchema,
	LearningReplayValidationSchema,
} from "../schemas/flywheel-learning-signal";
import {
	LearningCurvesReportSchema,
	ReferenceClassEstimateSchema,
	StrategyMapValidationSchema,
} from "../schemas/flywheel-learning-performance";
import { KnowledgeMarketReportSchema } from "../schemas/knowledge-market";

export const flywheelHealthContract = oc
	.route({ tags: ["flywheel"], prefix: "/flywheel" })
	.errors(baseErrors)
	.router({
		/**
		 * Get the flywheel pulse — latest activity timestamps across all cognitive layers
		 * GET /flywheel/pulse
		 */
		pulse: oc
			.route({
				method: "GET",
				path: "/pulse",
				summary: "Get flywheel pulse",
				description:
					"Returns the most recent activity across all flywheel layers: rationale, memory, skills, muscle memory, and tool execution. Powers the 'is it spinning?' heartbeat widget.",
				mcp: {
					tool: "get_flywheel_pulse",
					renameFrom: "pulse_flywheel_health",
					scope: "mcp:tedis.read",
				},
			})
			.input(z.object({ tediId: z.uuid() }))
			.output(FlywheelPulseSchema),

		/**
		 * Get fact lifecycle distribution
		 * GET /flywheel/fact-lifecycle
		 */
		factLifecycle: oc
			.route({
				method: "GET",
				path: "/fact-lifecycle",
				summary: "Get fact lifecycle distribution",
				description:
					"Returns the distribution of facts across lifecycle tiers (probation, active, gold) with confidence histogram. Powers the fact lifecycle chart.",
				mcp: {
					tool: "get_flywheel_fact_lifecycle",
					renameFrom: "fact_lifecycle",
					scope: "mcp:tedis.read",
				},
			})
			.input(
				z.object({
					tediId: z.uuid().optional(),
				}),
			)
			.output(FactLifecycleSchema),

		/**
		 * Get cron execution status
		 * GET /flywheel/crons
		 */
		crons: oc
			.route({
				method: "GET",
				path: "/crons",
				summary: "Get cron execution status",
				description:
					"Returns execution and canonical schedule state for the nine platform dogfood jobs. Budget-suppressed occurrences are state=budget_blocked with reason/reset evidence, not runtime failures. After cron-to-skill-workflow migration it prefers scheduled skill-run terminals and falls back to the legacy cron ledger for pre-cutover tenants.",
				mcp: {
					tool: "get_flywheel_cron_status",
					renameFrom: "crons_flywheel_health",
					scope: "mcp:tedis.read",
				},
			})
			.input(z.object({ tediId: z.uuid() }))
			.output(
				z.object({
					crons: z.array(CronExecutionSchema),
				}),
			),

		/**
		 * Read the current organization's canonical orphan-run candidates.
		 * GET /flywheel/orphan-run-health
		 */
		getOrphanRunHealth: oc
			.route({
				method: "GET",
				path: "/orphan-run-health",
				summary: "Get canonical orphan-run health",
				description:
					"Applies the same organization-scoped D1 predicate as the scheduled orphan sweep. Counts are exact when the bounded scan fits and explicitly lower-bounded when truncated; transcript-tail and facet latency analytics are not used as terminal evidence.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				z.object({
					sampleLimit: z.number().int().min(1).max(100).optional().default(25),
				}),
			)
			.output(OrphanRunHealthSchema),

		/**
		 * Record a cognitive cron execution stamp (runtime-internal write path)
		 * POST /flywheel/crons/executions
		 */
		recordCronExecution: oc
			.route({
				method: "POST",
				path: "/crons/executions",
				summary: "Record a cognitive cron execution stamp",
				description:
					"Writes a durable execution stamp for a cognitive cron fire: 'started' marks the fire running at dispatch; 'finished' seals it success/failure with a JSON summary of state transitions. Written mechanically by the tedi runtime on every fire — this ledger is what the crons health read reports.",
				mcp: { hidden: true, retired: true },
			})
			.input(RecordCronExecutionInputSchema)
			.output(z.object({ ok: z.literal(true) })),

		/**
		 * Get brain producer quality by source/automation kind.
		 * GET /flywheel/producer-quality
		 */
		producerQuality: oc
			.route({
				method: "GET",
				path: "/producer-quality",
				summary: "Get brain producer quality",
				description:
					"Scores automated and manual brain-write producers by provenance, lifecycle retention, retrieval, feedback, citation, and archive pressure.",
				mcp: {
					hidden: true,
					retired: true,
					tool: "get_flywheel_producer_quality",
					renameFrom: "producer_quality",
					scope: "mcp:tedis.read",
				},
			})
			.input(FlywheelWindowInputSchema)
			.output(BrainProducerQualitySchema),

		/**
		 * Project recent decision episodes into a graph-shaped payload.
		 * GET /flywheel/decision-episodes
		 */
		decisionEpisodes: oc
			.route({
				method: "GET",
				path: "/decision-episodes",
				summary: "Get decision episode projections",
				description:
					"Returns recent rationale records as graph-shaped decision episodes: cited facts, outcomes, work items, tool calls, and payment artifacts.",
				mcp: {
					tool: "list_flywheel_decision_episodes",
					renameFrom: "decision_episodes",
					scope: "mcp:tedis.read",
				},
			})
			.input(
				z.object({
					tediId: z.uuid(),
					limit: z.number().min(1).max(25).optional().default(10),
				}),
			)
			.output(
				z.object({
					episodes: z.array(DecisionEpisodeSchema),
					quality: DecisionEpisodeQualitySchema,
				}),
			),

		/**
		 * Validate whether outcomes create replayable learning signal.
		 * GET /flywheel/learning-validation
		 */
		learningValidation: oc
			.route({
				method: "GET",
				path: "/learning-validation",
				summary: "Validate learning replay signal",
				description:
					"Checks whether the tedi has enough completed, evidence-backed, attributed, contrastive decisions to prove that feedback can improve future behavior.",
				mcp: {
					hidden: true,
					retired: true,
					tool: "validate_flywheel_learning_replay",
					renameFrom: "learning_validation",
					scope: "mcp:tedis.read",
				},
			})
			.input(
				FlywheelWindowInputSchema.extend({
					windowDays: z.number().min(7).max(180).optional().default(30),
				}),
			)
			.output(LearningReplayValidationSchema),

		/**
		 * Get evidence-derived learning curves and regression alerts by task type.
		 * GET /flywheel/learning-curves
		 */
		learningCurves: oc
			.route({
				method: "GET",
				path: "/learning-curves",
				summary: "Get task-type learning curves",
				description:
					"Aggregates every completed episode in the selected window into bounded learning-curve points and reports mechanical regressions in success, steps, duration, and token cost.",
				mcp: {
					hidden: true,
					retired: true,
					tool: "get_flywheel_learning_curves",
					renameFrom: "learning_curves",
					scope: "mcp:tedis.read",
				},
			})
			.input(
				z.object({
					tediId: z.uuid(),
					windowDays: z.number().min(7).max(180).optional().default(30),
					minEpisodes: z.number().min(2).max(100).optional().default(4),
					maxPointsPerTask: z.number().min(2).max(50).optional().default(20),
					limit: z.number().min(1).max(50).optional().default(20),
					offset: z.number().min(0).optional().default(0),
					cohort: z
						.enum(["all", "organic", "operator", "scheduled_dogfood"])
						.optional()
						.default("all"),
				}),
			)
			.output(LearningCurvesReportSchema),

		/**
		 * Outside-view (reference-class) estimate for one task type.
		 * GET /flywheel/reference-class
		 */
		getReferenceClassEstimate: oc
			.route({
				method: "GET",
				path: "/reference-class",
				summary:
					"Get the outside-view reference-class estimate for a task type",
				description:
					"Reference-class forecasting (Kahneman-Tversky 1977; Lovallo & Kahneman 2003) over the tedi's own completed episodes: given a learning-curve task identity (explicit evidence.taskType, 'skill:{slug}', or rationale category), returns the distribution comparable episodes actually landed in — median/p80 duration and tool-call count, episode count, success rate, and trend — so planners estimate objectives/tasks from the outside view instead of the inside view.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(
				z.object({
					tediId: z.uuid(),
					taskType: z
						.string()
						.min(1)
						.max(500)
						.describe(
							"Learning-curve task identity: explicit evidence.taskType, 'skill:{slug}', or rationale category",
						),
					windowDays: z.number().min(7).max(180).optional().default(30),
				}),
			)
			.output(ReferenceClassEstimateSchema),

		/**
		 * Empirically validate benchmark v2's strategy map with lagged
		 * cross-correlations over daily buckets.
		 * GET /flywheel/strategy-map
		 */
		validateStrategyMap: oc
			.route({
				method: "GET",
				path: "/strategy-map",
				summary: "Validate the benchmark strategy map's causal lags",
				description:
					"Tests benchmark v2's leading→lagging causal hypotheses (skill reuse → decision success, linked episodes → completion quality, consolidation → citation) with lagged cross-correlations over daily buckets. Reports effect size (Pearson r) + paired-bucket sample size per lag and an honest supported/unsupported/insufficient_data verdict — no p-values.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(
				z.object({
					tediId: z.uuid(),
					windowDays: z.number().min(14).max(90).optional().default(28),
					maxLagDays: z.number().min(1).max(14).optional().default(7),
				}),
			)
			.output(StrategyMapValidationSchema),

		/**
		 * Get Davenport & Prusak knowledge-market telemetry for the org.
		 * GET /flywheel/knowledge-market
		 */
		getKnowledgeMarketReport: oc
			.route({
				method: "GET",
				path: "/knowledge-market",
				summary: "Get the org knowledge-market telemetry report",
				description:
					"Davenport & Prusak knowledge-market telemetry for the cross-tedi mesh: repute (whose skills and facts other tedis actually use), per-pair reciprocity balance (the price system), localness pathology (self-only skill use plus dead commons inventory), and market isolates (hoarding proxy). Org-scoped, windowed, read-only; every method caveat (fact-provenance proxy, scan truncation) is carried in the payload's caveats array.",
				mcp: { hidden: true, retired: true },
			})
			.input(
				z.object({
					windowDays: z.number().min(1).max(90).optional().default(14),
				}),
			)
			.output(KnowledgeMarketReportSchema),
	});

export type FlywheelHealthContract = typeof flywheelHealthContract;

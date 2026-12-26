/**
 * Dispatcher routing: the input a runner sends to choose a work tool and the
 * result it gets back.
 */

import * as z from "zod";
import { RouteAllowanceSchema } from "./allowance-forecast";
import { LocalExecutorSchema } from "./local-executor";
import { ResolvedRoutingModeSchema, RoutingScoreSchema } from "./routing-mode";
import { DecisionModelSchema } from "./jev";
import {
	effortSchema,
	RUNNER_MENU_MAX_CHOICES,
	runnerCapabilitiesSchema,
	runnerModelChoiceSchema,
} from "./runner-routing";
import { TaskFeaturesSchema } from "./task-features";

export const ChooseWorkToolInputSchema = z.strictObject({
	title: z.string().min(1).max(500),
	description: z.string().max(4_000).default(""),
	workKind: z.string().max(40).optional(),
	riskLevel: z.string().max(20).optional(),
	priority: z.string().max(20).optional(),
	size: z.string().max(40).optional(),
	tags: z.array(z.string().max(80)).max(20).default([]),
	tools: z
		.array(
			z.strictObject({
				executor: LocalExecutorSchema,
				capabilities: runnerCapabilitiesSchema
					.optional()
					.describe("Capabilities shared by every route on this tool"),
				menu: z
					.array(runnerModelChoiceSchema)
					.min(1)
					.max(RUNNER_MENU_MAX_CHOICES)
					.optional(),
				strengths: z
					.string()
					.min(1)
					.max(300)
					.describe("What this tool is good at, in the owner's words"),
				examples: z
					.array(z.string().min(1).max(200))
					.max(5)
					.default([])
					.describe("Tasks this tool did well, as titles"),
				load: z
					.strictObject({
						running: z.number().int().nonnegative(),
						waiting: z.number().int().nonnegative(),
						pacePressure: z
							.array(z.number().min(0).max(1))
							.max(RUNNER_MENU_MAX_CHOICES)
							.optional(),
						providerCapacity: z
							.array(
								z
									.strictObject({
										provider: z.string().min(1).max(240),
										allowanceLeftPercent: z.number().min(0).max(100).nullable(),
										resetsAt: z.iso.datetime().nullable(),
										backoffUntil: z.iso.datetime().nullable(),
										recentAttempts: z.number().int().nonnegative(),
										fastOrLimitFailureShare: z.number().min(0).max(1),
										planPicks: z.number().int().nonnegative().optional(),
										allowance: RouteAllowanceSchema.optional().describe(
											"The route's subscription forecast to reset, or its startup credits",
										),
									})
									.nullable(),
							)
							.max(RUNNER_MENU_MAX_CHOICES)
							.optional()
							.describe(
								"Provider readings and last-day failures, in menu order",
							),
						allowanceLeftPercent: z.number().min(0).max(100).nullable(),
						resetsAt: z.iso.datetime().nullable(),
						recent: z
							.strictObject({
								finished: z.number().int().nonnegative(),
								failed: z.number().int().nonnegative(),
								total: z.number().int().nonnegative(),
							})
							.nullable()
							.describe("Results on its tasks in the last 14 days"),
					})
					.optional()
					.describe("What this tool is doing now and how it did lately"),
			}),
		)
		.min(1)
		.max(32)
		.refine(
			(tools) =>
				new Set(tools.map((tool) => tool.executor)).size === tools.length,
			"Duplicate tool",
		)
		.describe("Only the tools available right now"),
	model: DecisionModelSchema.optional().describe(
		"Use typesafe/jev to ask Jev. Otherwise measured outcomes decide, with Clef for routes that lack both route and family history.",
	),
	preferConfiguredOrder: z
		.boolean()
		.optional()
		.describe(
			"Choose the first eligible route in the runner's configured order instead of ranking routes by outcomes or cost.",
		),
	allowancePacing: z
		.boolean()
		.optional()
		.describe(
			"Among comparable routes, honor funded credit pools listed before spare subscription allowance, then rank by allowance pace instead of share limits.",
		),
	stepUp: z
		.boolean()
		.optional()
		.describe("Accepted from older runners and ignored"),
	workItemId: z
		.string()
		.min(1)
		.max(128)
		.optional()
		.describe(
			"The Work Item being routed: its routing mode pin, or its project's, applies before the organization's",
		),
	shadow: z
		.boolean()
		.optional()
		.describe(
			"Older runner comparison: use the measured picker without calling a decision model",
		),
	workVersion: z.number().int().positive().optional(),
	afterAttemptId: z.string().min(1).max(128).optional(),
});
export type ChooseWorkToolInput = z.infer<typeof ChooseWorkToolInputSchema>;

/**
 * Why a route was picked, in numbers and short phrases only: never the Work
 * text or a prompt. `cutoff` is the lowest probability Clef accepts and is null
 * when no Clef judgment ran (a measured pick or a retry that kept its route).
 */
export const RouteReasonSchema = z.object({
	probability: z.number().min(0).max(1).nullable(),
	cutoff: z.number().min(0).max(1).nullable(),
	refused: z
		.array(
			z.object({
				route: z.string().max(200),
				why: z.string().max(200),
			}),
		)
		.max(16),
});
export type RouteReason = z.infer<typeof RouteReasonSchema>;

export const ChooseWorkToolResultSchema = z.object({
	decisionId: z.string().uuid().optional(),
	chosenKey: z.string().optional(),
	evidence: z
		.string()
		.optional()
		.describe("Plain reason for the selected route"),
	evidenceRefs: z.array(z.string()).optional(),
	status: z
		.enum(["ok", "unavailable"])
		.describe("`unavailable` when no eligible route could be selected"),
	executor: LocalExecutorSchema.nullable(),
	confidence: z.number().min(0).max(1).nullable(),
	probabilities: z.record(z.string(), z.number()).nullable(),
	model: z.string().describe("The decision model that made the pick"),
	decider: z.enum(["Clef", "Jev"]).optional(),
	selectedModel: z
		.string()
		.min(1)
		.max(240)
		.optional()
		.describe("The execution model selected from the menu"),
	effort: effortSchema.nullable().optional(),
	selectionConfidence: z.number().min(0).max(1).optional(),
	routeReason: RouteReasonSchema.optional().describe(
		"Probability, cutoff and refused routes behind the pick",
	),
	features: TaskFeaturesSchema.nullable()
		.optional()
		.describe(
			"Task difficulty, area and size Clef read from the Work text; null when extraction failed",
		),
	latencyMs: z.number().int().nonnegative(),
	reason: z
		.string()
		.nullable()
		.describe(
			"Decision context for a menu pick, or why the decision was unavailable",
		),
	routingMode: ResolvedRoutingModeSchema.optional().describe(
		"The routing mode for this Work Item and where it was set",
	),
	scoring: RoutingScoreSchema.optional().describe(
		"Each runnable route's results and the one reason for the pick",
	),
});
export type ChooseWorkToolResult = z.infer<typeof ChooseWorkToolResultSchema>;

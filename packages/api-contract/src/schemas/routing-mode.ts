import { creditPoolReadingSchema } from "./runner-providers";
import * as z from "zod";
import { routingTierSchema } from "./runner-routing";
import { TaskFeatureEvidenceSchema, TaskFeaturesSchema } from "./task-features";

/** OS app entry for the routing mode settings view. */
export const ROUTING_MODE_ENTRY = "tedix:app/routing-mode";

/**
 * How Clef and the nightly retune trade quality against cost:
 * `adaptive` balances both from measured outcomes (default), `quality`
 * prefers the strongest agent, model and effort that succeeds, and `economy`
 * takes the cheapest one whose success rate stays above the floor.
 */
export const RoutingModeSchema = z.enum(["adaptive", "quality", "economy"]);
export type RoutingMode = z.infer<typeof RoutingModeSchema>;

/** Where a mode is set. A Work Item pin wins over a project pin over the organization. */
export const RoutingModeScopeSchema = z.enum([
	"organization",
	"project",
	"work_item",
]);
export type RoutingModeScope = z.infer<typeof RoutingModeScopeSchema>;

export const RoutingModeSourceSchema = z.enum([
	"default",
	"organization",
	"project",
	"work_item",
]);
export type RoutingModeSource = z.infer<typeof RoutingModeSourceSchema>;

export const DEFAULT_ECONOMY_SUCCESS_FLOOR = 0.8;

export const ResolvedRoutingModeSchema = z.object({
	mode: RoutingModeSchema,
	source: RoutingModeSourceSchema,
	/** Lowest acceptable success rate in Economy mode. */
	economySuccessFloor: z.number().min(0).max(1),
});
export type ResolvedRoutingMode = z.infer<typeof ResolvedRoutingModeSchema>;

export const RoutingModePinSchema = z.object({
	scope: z.enum(["project", "work_item"]),
	scopeId: z.string(),
	label: z.string().nullable(),
	mode: RoutingModeSchema,
	updatedAt: z.string(),
	updatedBy: z.string().nullable(),
});

export const RoutingPickSchema = z.object({
	id: z.string(),
	at: z.string(),
	workItemId: z.string().nullable(),
	workTitle: z.string().nullable(),
	mode: RoutingModeSchema,
	modeSource: RoutingModeSourceSchema,
	status: z.enum(["ok", "unavailable"]),
	executor: z.string().nullable(),
	likelihood: z.number().min(0).max(1).nullable(),
	offered: z.array(z.string()),
	model: z.string(),
	reason: z
		.string()
		.nullable()
		.describe(
			"The evidence Clef was given for its pick, or why it did not answer",
		),
});
export type RoutingPick = z.infer<typeof RoutingPickSchema>;

/** Organization-wide outcomes in one window, from recorded Work Attempts. */
export const RoutingOutcomeWindowSchema = z.object({
	days: z.union([z.literal(7), z.literal(30)]),
	attempts: z.number().int().nonnegative(),
	succeeded: z.number().int().nonnegative(),
	landedItems: z.number().int().nonnegative(),
	successRate: z.number().min(0).max(1).nullable(),
	/** Known spend divided by landed items with known spend; null when unknown. */
	costPerSuccessUsd: z.number().nonnegative().nullable(),
});
export type RoutingOutcomeWindow = z.infer<typeof RoutingOutcomeWindowSchema>;

export const RoutingTrendSchema = z.object({
	/** Last 7 days against the 30-day average. */
	costPerSuccess: z.enum(["lower", "higher", "steady", "unknown"]),
	successRate: z.enum(["higher", "lower", "steady", "unknown"]),
});

export const RoutingAgentOutcomeSchema = z.object({
	executor: z.string(),
	model: z.string().nullable(),
	attempts: z.number().int().nonnegative(),
	successRate: z.number().min(0).max(1).nullable(),
	costPerSuccessUsd: z.number().nonnegative().nullable(),
});

/** One kind of Work on one tool, model and effort in one week. */
export const RoutingKindWeekSchema = z.object({
	attempts: z.number().int().nonnegative(),
	/** Succeeded and not reworked by a later Attempt. */
	verifiedRate: z.number().min(0).max(1).nullable(),
	costPerSuccessUsd: z.number().nonnegative().nullable(),
	/** Mean Attempt number of succeeded Attempts: 1 is a first-try success. */
	roundsPerSuccess: z.number().nonnegative().nullable(),
	timePerSuccessMs: z.number().nonnegative().nullable(),
	/** Share of Work Items whose Attempts stopped to wait on a person. */
	personAskRate: z.number().min(0).max(1).nullable(),
});

export const RoutingKindOutcomeSchema = z.object({
	workKind: z.string(),
	tool: z.string().nullable(),
	model: z.string().nullable(),
	effort: z.string().nullable(),
	/** The last 7 days. */
	thisWeek: RoutingKindWeekSchema,
	/** The 7 days before that. */
	previousWeek: RoutingKindWeekSchema,
});
export type RoutingKindOutcome = z.infer<typeof RoutingKindOutcomeSchema>;

export const GetRoutingModeInputSchema = z
	.strictObject({ includeTaskLabels: z.boolean().optional() })
	.default({});

export const GetRoutingModeResultSchema = z.object({
	organization: ResolvedRoutingModeSchema,
	canEdit: z.boolean(),
	pins: z.array(RoutingModePinSchema),
	recentPicks: z.array(RoutingPickSchema),
	outcomes: z.object({
		windows: z.array(RoutingOutcomeWindowSchema),
		trend: RoutingTrendSchema,
		/** 30-day outcomes per agent and model, most attempts first. */
		agents: z.array(RoutingAgentOutcomeSchema),
		/** This week against the week before, per kind of Work and setting. */
		byKind: z.array(RoutingKindOutcomeSchema).max(40),
		/** A 30-day comparison. For effort, the prediction is Clef's size label. */
		taskLabels: z
			.object({
				since: z.string(),
				until: z.string(),
				groups: z.array(
					z.object({
						workKind: z.string(),
						workClass: z.string().nullable(),
						dimension: z.enum(["difficulty", "area", "size", "effort"]),
						compared: z.number().int().nonnegative(),
						matched: z.number().int().nonnegative(),
						agreementRate: z.number().min(0).max(1).nullable(),
						comparisons: z.array(
							z.object({
								predicted: z.string(),
								realized: z.string().nullable(),
								attempts: z.number().int().positive(),
							}),
						),
					}),
				),
			})
			.optional(),
	}),
});
export type GetRoutingModeResult = z.infer<typeof GetRoutingModeResultSchema>;

export const SetRoutingModeInputSchema = z.discriminatedUnion("scope", [
	z.strictObject({
		scope: z.literal("organization"),
		mode: RoutingModeSchema,
		economySuccessFloor: z.number().min(0.5).max(0.99).optional(),
	}),
	z.strictObject({
		scope: z.enum(["project", "work_item"]),
		scopeId: z.string().trim().min(1).max(128),
		/** null removes the pin so the wider setting applies again. */
		mode: RoutingModeSchema.nullable(),
	}),
]);
export type SetRoutingModeInput = z.infer<typeof SetRoutingModeInputSchema>;

export const ResolveRoutingModeInputSchema = z.strictObject({
	workItemId: z.string().trim().min(1).max(128).optional(),
	projectId: z.string().trim().min(1).max(128).optional(),
});

export const ScoredRoutingChoiceSchema = z.object({
	key: z.string(),
	tool: z.string(),
	model: z.string().nullable(),
	effort: z.string().nullable(),
	/** The harness that runs the route, the provider serving the model, and the model. Older receipts omit this. */
	route: z
		.object({
			harness: z.string(),
			provider: z.string().nullable(),
			model: z.string().nullable(),
		})
		.optional(),
	/** Settled results on this route for this kind of Work. */
	attempts: z.number().int().nonnegative(),
	/** Successes among those results, verified or self-reported. Older receipts omit this. */
	successes: z.number().int().nonnegative().optional(),
	/** Successes confirmed by a Check, review or approval, or settled as succeeded. Older receipts omit this. */
	verifiedSuccesses: z.number().int().nonnegative().optional(),
	/** Landings not yet confirmed or refuted, counted below a verified success. Older receipts omit this. */
	selfReportedSuccesses: z.number().int().nonnegative().optional(),
	/** Measured success rate; null without results. Older receipts omit this. */
	successRate: z.number().min(0).max(1).nullable().optional(),
	/** Success rate counting the excluded failures too; set only when some were excluded. */
	rawSuccessRate: z.number().min(0).max(1).optional(),
	/** Failures kept out of `attempts` because the model did not own them, or their cause is unknown. */
	excludedFailures: z
		.object({
			dispatch: z.number().int().nonnegative(),
			infrastructure: z.number().int().nonnegative(),
			unknown: z.number().int().nonnegative(),
		})
		.optional(),
	expectedCostUsd: z.number().nonnegative().nullable(),
	/**
	 * Expected spend until the Work lands: the cost per run, failed runs
	 * included, over the success estimate. Null when the cost is unknown.
	 * Older receipts omit it.
	 */
	expectedCostPerLandedUsd: z.number().nonnegative().nullable().optional(),
	/** Own results with a recorded cost; against `attempts` this is the route's pricing coverage. */
	pricedAttempts: z.number().int().nonnegative().optional(),
	/** Why the cost is unknown: the route has no results yet, or none of its results is priced. */
	costUnknownReason: z.enum(["no_results", "unpriced_results"]).optional(),
	/** Metered spend (credits or provider bills), or a share of a subscription plan's allowance. */
	costBasis: z.enum(["metered_rate", "subscription_share"]).optional(),
	costSource: z.enum(["measured", "similar", "none"]).optional(),
	/** Mean wall time of the route's measured runs; null without one. Older receipts omit it. */
	expectedDurationMs: z.number().nonnegative().nullable().optional(),
	/** Whether the route has its own measured results. */
	measured: z.boolean(),
	evidenceLevel: z.enum(["route", "model", "family", "all", "none"]).optional(),
	expectedSuccess: z.number().min(0).max(1).optional(),
	/** The estimate before the routing calibration's offset; set only when one applied. */
	uncalibratedSuccess: z.number().min(0).max(1).optional(),
	/** The routing calibration's offset for this route and kind of Work, as a fraction. */
	calibrationOffset: z.number().min(-1).max(1).optional(),
	/** Eligible after allowance pacing, including when every route would be paced. */
	eligible: z.boolean().optional(),
	/** The runner's allowance forecast for this route, when allowance pacing chose. */
	allowance: z
		.object({
			state: z.string().max(40),
			summary: z.string().max(300).nullable(),
		})
		.optional(),
	creditPool: creditPoolReadingSchema.optional(),
	creditHold: z.string().optional(),
	// Older receipts from the scored pick also carry these.
	frontier: z.boolean().optional(),
	weightedAttempts: z.number().nonnegative().optional(),
	expectedOwnerQuestionCostUsd: z.number().nonnegative().optional(),
	score: z.number().optional(),
	source: z.enum(["similar", "kind", "none"]).optional(),
	clearsBar: z.boolean().optional(),
});

/** Each runnable route's results and the reason for the pick. */
export const RoutingScoreSchema = z.object({
	/** Older receipts use best_measured or omit the basis. */
	basis: z.enum(["sampled", "best_measured", "default_route"]).optional(),
	chosen: z.string().nullable(),
	fallback: z
		.enum([
			"no_route",
			// Older receipts only.
			"thin_data",
			"no_frontier_choice",
			"below_success_floor",
		])
		.nullable(),
	choices: z.array(ScoredRoutingChoiceSchema).max(64),
	summary: z.string(),
	/** Subscription windows with headroom on comparable routes while allowance pacing picked a metered route. */
	subscriptionHeadroomSkipped: z.array(z.string().max(200)).max(16).optional(),
	/** Subscription windows with headroom only on routes below the success margin when a metered route was picked. */
	subscriptionHeadroomBelowMargin: z
		.array(z.string().max(200))
		.max(16)
		.optional(),
	// Older receipts from the scored pick also carry these.
	importance: z.enum(["routine", "important", "critical"]).optional(),
	bar: z.number().min(0).max(1).optional(),
	successValueUsd: z.number().nonnegative().optional(),
	frontierFloor: z.boolean().optional(),
	explorationShare: z.number().min(0).max(1).optional(),
	explored: z.literal(true).optional(),
	escalatedFrom: z.string().nullable().optional(),
	rung: z.enum(["stronger_settings", "reviewer", "split", "owner"]).optional(),
});

export const RoutingHistoryCursorSchema = z.object({
	at: z.iso.datetime(),
	id: z.string().min(1).max(128),
});

export const RoutingHistoryInputSchema = z.strictObject({
	workItemId: z.string().trim().min(1).max(128).optional(),
	decider: z.enum(["Clef", "Jev"]).optional(),
	status: RoutingPickSchema.shape.status.optional(),
	since: z.iso.datetime().optional(),
	until: z.iso.datetime().optional(),
	collapse: z.boolean().optional(),
	/** Add each decision's diagnostic: the runner policy revision in effect, menu order and evidence freshness. */
	explain: z.boolean().optional(),
	cursor: RoutingHistoryCursorSchema.optional(),
	limit: z.number().int().min(1).max(50).default(20),
});

export const RoutingDecisionDetailSchema = z.object({
	selectedModel: z.string().nullable(),
	effort: z.string().nullable(),
	chosenKey: z.string().nullable(),
	afterAttemptId: z.string().nullable(),
	/** Older receipts only: a step up after neither decider picked. */
	stepUp: z.boolean().optional(),
	shadow: z.boolean().optional(),
	/** Work tier from its routing labels. Older receipts omit it. */
	workTier: routingTierSchema.optional(),
	scoring: RoutingScoreSchema.nullable(),
	probabilities: z.record(z.string(), z.number()).nullable(),
	/** Task difficulty, area and size Clef read; null when extraction failed. Older receipts omit it. */
	features: TaskFeaturesSchema.nullable().optional(),
	/** Which results the route was scored on. Older receipts omit it. */
	featureEvidence: TaskFeatureEvidenceSchema.optional(),
	/**
	 * Jev decisions only: the routes Jev was given and whether it was asked.
	 * Older receipts omit it.
	 */
	jev: z
		.object({
			called: z.boolean(),
			shortlist: z
				.array(
					z.object({
						key: z.string(),
						executor: z.string(),
						model: z.string().nullable(),
						effort: z.string().nullable(),
					}),
				)
				.max(64),
		})
		.optional(),
	/** Offers dropped because admission would refuse their unpriced lane executor. Older receipts omit it. */
	laneDropped: z
		.array(
			z.object({
				executor: z.string(),
				model: z.string().nullable(),
				reason: z.string(),
			}),
		)
		.max(64)
		.optional(),
	menu: z.array(
		z.object({
			executor: z.string(),
			routes: z.array(
				z.object({
					model: z.string(),
					effort: z.string().nullable(),
				}),
			),
		}),
	),
});
export type RoutingDecisionDetail = z.infer<typeof RoutingDecisionDetailSchema>;

/**
 * Freshness of the evidence a route was weighed on. `unknown` means the
 * picker could not trust a balance or allowance reading: stale, missing, from
 * the future, or never reported.
 */
export const RoutingEvidenceFreshnessSchema = z.enum(["fresh", "unknown"]);

/** One offered route in a decision diagnostic. */
export const RoutingDiagnosticRouteSchema = z.object({
	key: z.string(),
	route: z.string(),
	/** Position in the order the runner offered the routes (1 = first). Never derived from scores. */
	menuPosition: z.number().int().positive(),
	/** Position in the runner policy rule in effect; null when no rule lists every offered route. */
	policyPosition: z.number().int().positive().nullable(),
	/** Rank by expected success, highest first (1 = best). */
	scoreRank: z.number().int().positive(),
	eligible: z.boolean().nullable(),
	/** Eligible and within the success margin of the best eligible route, so the picker compares it on allowance and cost. */
	comparable: z.boolean(),
	expectedSuccess: z.number().min(0).max(1).nullable(),
	/** The routing calibration's offset added to the estimate; null when none applied. */
	calibrationOffset: z.number().min(-1).max(1).nullable(),
	/** Rank by the estimate before calibration (1 = best). */
	uncalibratedRank: z.number().int().positive(),
	expectedCostPerLandedUsd: z.number().nonnegative().nullable(),
	costBasis: z.enum(["metered_rate", "subscription_share"]).nullable(),
	/** Subscription allowance state as saved on the decision; null for metered routes. */
	allowance: z
		.object({
			state: z.string().max(40),
			freshness: RoutingEvidenceFreshnessSchema,
		})
		.nullable(),
	/** Credit balance evidence for metered routes; null for subscription routes. */
	balance: z
		.object({
			freshness: RoutingEvidenceFreshnessSchema,
			/** The pool's constraint, or "not reported" without a pool reading. */
			note: z.string().max(80),
			asOf: z.iso.datetime().nullable(),
			/** Minutes between the balance reading and the decision. */
			ageMinutes: z.number().nullable(),
			remainingUsd: z.number().nullable(),
		})
		.nullable(),
});

export const RoutingDecisionDiagnosticSchema = z.object({
	/** The runner policy revision saved most recently at or before the decision. */
	policyRevision: z
		.object({
			revision: z.number().int().positive(),
			savedAt: z.iso.datetime(),
		})
		.nullable(),
	/** The first policy rule that lists every offered route; null when none does. */
	rule: z.string().nullable(),
	basis: z.enum(["allowance_pacing", "configured_order", "scored", "none"]),
	routes: z.array(RoutingDiagnosticRouteSchema).max(64),
	eligibleKeys: z.array(z.string()).max(64),
	chosen: z
		.object({
			key: z.string(),
			menuPosition: z.number().int().positive(),
			policyPosition: z.number().int().positive().nullable(),
			scoreRank: z.number().int().positive(),
			/** Whether the chosen route was the first eligible route in menu order. */
			firstEligibleInMenu: z.boolean(),
			/** Whether the chosen route was the first eligible route in the policy rule; null without one. */
			firstEligibleInPolicy: z.boolean().nullable(),
			/** Whether the chosen route had the highest expected success. */
			bestScore: z.boolean(),
			/** Whether it also had the highest expected success before calibration. */
			bestBeforeCalibration: z.boolean(),
			reason: z.string().nullable(),
		})
		.nullable(),
});
export type RoutingDecisionDiagnostic = z.infer<
	typeof RoutingDecisionDiagnosticSchema
>;

export const RoutingHistoryResultSchema = z.object({
	data: z.array(
		RoutingPickSchema.extend({
			decider: z.enum(["Clef", "Jev"]).nullable(),
			workVersion: z.number().int().positive().nullable(),
			detail: RoutingDecisionDetailSchema.extend({
				selectedRank: z
					.number()
					.int()
					.nonnegative()
					.nullable()
					.optional()
					.describe(
						"Zero-based position of the final pick in the offered route order, or null if it is unknown.",
					),
			}).nullable(),
			/** Present when the request set `explain`. */
			diagnostic: RoutingDecisionDiagnosticSchema.nullable().optional(),
			repeatCount: z.number().int().positive(),
			attempts: z.array(
				z.object({
					id: z.string(),
					attemptNumber: z.number().int(),
					runtimeState: z.string(),
					outcome: z.string().nullable(),
				}),
			),
		}),
	),
	nextCursor: RoutingHistoryCursorSchema.nullable(),
});
export type RoutingHistoryResult = z.infer<typeof RoutingHistoryResultSchema>;

import * as z from "zod";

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

export const GetRoutingModeInputSchema = z.strictObject({}).default({});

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

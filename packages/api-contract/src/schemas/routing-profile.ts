import * as z from "zod";

export const RoutingProfileScopeSchema = z.enum([
	"organization",
	"project",
	"owner",
]);
export type RoutingProfileScope = z.infer<typeof RoutingProfileScopeSchema>;

/**
 * One route as an owner names it: the tool, and optionally the model and
 * effort exactly as the runner offers them. A missing model or effort
 * matches any.
 */
export const RoutingRouteRefSchema = z.strictObject({
	tool: z.string().trim().min(1).max(64),
	model: z.string().trim().min(1).max(240).nullable(),
	effort: z.string().trim().min(1).max(32).nullable(),
});
export type RoutingRouteRef = z.infer<typeof RoutingRouteRefSchema>;

/** Turns a route on or off for Clef. Routes are on unless switched off. */
export const RoutingRoutePreferenceSchema = RoutingRouteRefSchema.extend({
	enabled: z.boolean(),
});

const routes = z.array(RoutingRoutePreferenceSchema).max(64);
const routeDescriptions = z.record(
	z.string().regex(/^[\w.-]{1,128}$/),
	z.string().trim().min(1).max(300),
);

const ladderRoute = RoutingRouteRefSchema.extend({
	model: RoutingRouteRefSchema.shape.model.unwrap(),
});

const escalationLadder = z
	.strictObject({
		steps: z
			.array(z.array(ladderRoute).min(1).max(16))
			.min(2)
			.max(6)
			.describe(
				"Ordered groups of interchangeable routes, starting with the least expensive suitable routes.",
			),
		hardStart: ladderRoute
			.optional()
			.describe("An allowance-paced route that can start Work marked hard."),
	})
	.superRefine(({ steps, hardStart }, context) => {
		const seen: z.infer<typeof ladderRoute>[] = [];
		for (const [step, routes] of steps.entries()) {
			for (const [index, route] of routes.entries()) {
				if (
					[...seen, ...(hardStart ? [hardStart] : [])].some(
						(other) =>
							other.tool === route.tool &&
							other.model === route.model &&
							(other.effort === null ||
								route.effort === null ||
								other.effort === route.effort),
					)
				) {
					context.addIssue({
						code: "custom",
						path: ["steps", step, index],
						message: "A route must belong to only one step or the hard start.",
					});
				}
				seen.push(route);
			}
		}
	});

/** The largest share of recent picks one model gets unless the profile says otherwise. */
export const DEFAULT_MAX_ROUTE_SHARE = 0.5;

const maxRouteShare = z
	.number()
	.min(0.1)
	.max(1)
	.describe(
		"Largest share of the recent picks (6 hours unless decisions.recentPicksHours is set) one model may take, across every harness and provider, while another model can run. 1 turns the limit off. Default 0.5.",
	);

const percentage = z.number().min(0).max(100);

/** The numbers Clef decides with. A value left out uses its default. */
export const RoutingDecisionsSchema = z.strictObject({
	successMarginPercent: percentage
		.optional()
		.describe(
			"Routes within this many points of the best expected success count as equally good. Default 5.",
		),
	creditSuccessMarginPercent: percentage
		.optional()
		.describe(
			"The same margin for a daily credit budget on routine coding. Default 8.",
		),
	subscriptionSuccessMarginPercent: percentage
		.optional()
		.describe(
			"The same margin for a subscription with allowance to spare, so a weekly allowance already paid for is used before credits. Applies when it is wider than successMarginPercent. Default 5.",
		),
	surplusSuccessMarginPercent: percentage
		.optional()
		.describe(
			"The same margin for a barely tried route whose allowance would go unused. Default 15.",
		),
	surplusPercent: percentage
		.optional()
		.describe(
			"Allowance forecast to be left above the reserve at reset before it counts as unused. Default 10.",
		),
	costTiePercent: percentage
		.optional()
		.describe(
			"Credit routes this close to the lowest cost compete on speed. Default 20.",
		),
	exploreBelowResults: z
		.number()
		.int()
		.min(0)
		.max(10_000)
		.optional()
		.describe("A route with fewer results is barely tried. Default 20."),
	hardExplorePercent: percentage
		.optional()
		.describe(
			"Share of hard Work that may try such a route while its allowance goes unused. Default 50.",
		),
	recentPicksHours: z
		.number()
		.positive()
		.max(168)
		.optional()
		.describe("Hours of picks that maxRouteShare looks at. Default 6."),
	minRecentPicks: z
		.number()
		.int()
		.min(1)
		.max(1_000)
		.optional()
		.describe("Fewer picks than this hold no route back. Default 10."),
	minConfidencePercent: percentage
		.optional()
		.describe(
			"Below this confidence Clef's own judgment gives way to measured results. Default 30.",
		),
});
export type RoutingDecisions = z.infer<typeof RoutingDecisionsSchema>;

export const DEFAULT_ROUTING_DECISIONS: Required<RoutingDecisions> = {
	successMarginPercent: 5,
	creditSuccessMarginPercent: 8,
	subscriptionSuccessMarginPercent: 5,
	surplusSuccessMarginPercent: 15,
	surplusPercent: 10,
	costTiePercent: 20,
	exploreBelowResults: 20,
	hardExplorePercent: 50,
	recentPicksHours: 6,
	minRecentPicks: 10,
	minConfidencePercent: 30,
};

/**
 * What an owner sets for routing: the default route Clef uses while no
 * route has enough results for this kind of Work, routes switched on
 * or off, and how much of the recent picks one model may take.
 */
export const RoutingProfileSchema = z.strictObject({
	defaultRoute: RoutingRouteRefSchema.nullable(),
	routes,
	routeDescriptions: routeDescriptions.optional(),
	maxRouteShare: maxRouteShare.optional(),
	escalationLadder: escalationLadder.nullable().optional(),
	decisions: RoutingDecisionsSchema.optional(),
});
export type RoutingProfile = z.infer<typeof RoutingProfileSchema>;

export const RoutingProfilePatchSchema = z.strictObject({
	/** null clears an inherited default route. */
	defaultRoute: RoutingRouteRefSchema.nullable().optional(),
	routes: routes.optional(),
	routeDescriptions: routeDescriptions.optional(),
	maxRouteShare: maxRouteShare.optional(),
	escalationLadder: escalationLadder.nullable().optional(),
	decisions: RoutingDecisionsSchema.optional(),
});
export type RoutingProfilePatch = z.infer<typeof RoutingProfilePatchSchema>;

const scopeId = z.string().trim().min(1).max(128);
/** Which routing profile to read. Without scope it is the organization's. */
export const RoutingProfileTargetSchema = z.union([
	z.strictObject({
		scope: z
			.literal("organization")
			.default("organization")
			.describe(
				"organization, or leave it out to read the organization's profile",
			),
	}),
	z.strictObject({
		scope: z.enum(["project", "owner"]),
		scopeId: scopeId.describe("The project ID, or the owner's user ID"),
	}),
]);
export type RoutingProfileTarget = z.infer<typeof RoutingProfileTargetSchema>;

export const SetRoutingProfileInputSchema = z.discriminatedUnion("scope", [
	z.strictObject({
		scope: z.literal("organization"),
		patch: RoutingProfilePatchSchema.nullable(),
	}),
	z.strictObject({
		scope: z.enum(["project", "owner"]),
		scopeId,
		patch: RoutingProfilePatchSchema.nullable(),
	}),
]);
export type SetRoutingProfileInput = z.infer<
	typeof SetRoutingProfileInputSchema
>;

/** Read without refusing a decision number that this version does not know yet. */
const ReadRoutingProfileSchema = RoutingProfileSchema.extend({
	decisions: z.object(RoutingDecisionsSchema.shape).optional(),
});

export const RoutingProfileStateSchema = z.object({
	canEdit: z.boolean(),
	inherited: ReadRoutingProfileSchema,
	effective: ReadRoutingProfileSchema,
	patch: RoutingProfilePatchSchema.nullable(),
});
export type RoutingProfileState = z.infer<typeof RoutingProfileStateSchema>;

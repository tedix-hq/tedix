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
export type RoutingRoutePreference = z.infer<
	typeof RoutingRoutePreferenceSchema
>;

const routes = z.array(RoutingRoutePreferenceSchema).max(64);
const routeDescriptions = z.record(
	z.string().regex(/^[\w.-]{1,128}$/),
	z.string().trim().min(1).max(300),
);

/** The largest share of recent picks one model gets unless the profile says otherwise. */
export const DEFAULT_MAX_ROUTE_SHARE = 0.5;

const maxRouteShare = z
	.number()
	.min(0.1)
	.max(1)
	.describe(
		"Largest share of the last 6 hours' picks one model may take, across every harness and provider, while another model can run. 1 turns the limit off. Default 0.5.",
	);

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
});
export type RoutingProfile = z.infer<typeof RoutingProfileSchema>;

export const RoutingProfilePatchSchema = z.strictObject({
	/** null clears an inherited default route. */
	defaultRoute: RoutingRouteRefSchema.nullable().optional(),
	routes: routes.optional(),
	routeDescriptions: routeDescriptions.optional(),
	maxRouteShare: maxRouteShare.optional(),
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

export const RoutingProfileStateSchema = z.object({
	canEdit: z.boolean(),
	inherited: RoutingProfileSchema,
	effective: RoutingProfileSchema,
	patch: RoutingProfilePatchSchema.nullable(),
});
export type RoutingProfileState = z.infer<typeof RoutingProfileStateSchema>;

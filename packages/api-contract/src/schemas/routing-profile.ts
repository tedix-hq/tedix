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

/**
 * What an owner sets for routing: the default route Clef uses while no
 * route has enough results for this kind of Work, and routes switched on
 * or off.
 */
export const RoutingProfileSchema = z.strictObject({
	defaultRoute: RoutingRouteRefSchema.nullable(),
	routes,
	routeDescriptions: routeDescriptions.optional(),
});
export type RoutingProfile = z.infer<typeof RoutingProfileSchema>;

export const RoutingProfilePatchSchema = z.strictObject({
	/** null clears an inherited default route. */
	defaultRoute: RoutingRouteRefSchema.nullable().optional(),
	routes: routes.optional(),
	routeDescriptions: routeDescriptions.optional(),
});
export type RoutingProfilePatch = z.infer<typeof RoutingProfilePatchSchema>;

const scopeId = z.string().trim().min(1).max(128);
export const RoutingProfileTargetSchema = z.discriminatedUnion("scope", [
	z.strictObject({ scope: z.literal("organization") }),
	z.strictObject({ scope: z.enum(["project", "owner"]), scopeId }),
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

import {
	DEFAULT_ROUTING_DECISIONS,
	type RoutingDecisions,
	type RoutingProfile,
	type RoutingProfilePatch,
	RoutingProfilePatchSchema,
	type RoutingRouteRef,
} from "@tedix/api-contract/schemas/routing-profile";

export const DEFAULT_ROUTING_PROFILE: RoutingProfile = {
	defaultRoute: null,
	routes: [],
};

/** The profile's decision numbers, with the default for each it leaves out. */
export const routingDecisions = (
	profile?: Pick<RoutingProfile, "decisions">,
): Required<RoutingDecisions> => ({
	...DEFAULT_ROUTING_DECISIONS,
	...profile?.decisions,
});

const sameRef = (a: RoutingRouteRef, b: RoutingRouteRef) =>
	a.tool === b.tool && a.model === b.model && a.effort === b.effort;

/** A narrower scope's default route replaces the wider one; its route preferences replace the same routes. */
export function applyRoutingProfilePatch(
	profile: RoutingProfile,
	patch: RoutingProfilePatch,
): RoutingProfile {
	const routes = patch.routes ?? [];
	return {
		defaultRoute:
			patch.defaultRoute === undefined
				? profile.defaultRoute
				: patch.defaultRoute,
		routes: [
			...profile.routes.filter(
				(route) => !routes.some((next) => sameRef(route, next)),
			),
			...routes,
		],
		...((patch.escalationLadder !== undefined ||
			profile.escalationLadder !== undefined) && {
			escalationLadder:
				patch.escalationLadder === undefined
					? profile.escalationLadder
					: patch.escalationLadder,
		}),
		...(patch.routeDescriptions !== undefined && {
			routeDescriptions: {
				...profile.routeDescriptions,
				...patch.routeDescriptions,
			},
		}),
		...((patch.maxRouteShare ?? profile.maxRouteShare) !== undefined && {
			maxRouteShare: patch.maxRouteShare ?? profile.maxRouteShare,
		}),
		...((patch.decisions ?? profile.decisions) && {
			decisions: { ...profile.decisions, ...patch.decisions },
		}),
	};
}

/**
 * A stored patch, keeping only the fields profiles still have. Patches
 * saved before bars and success values were removed keep their default
 * route and route preferences, if any.
 */
export function readStoredRoutingProfilePatch(
	value: unknown,
): RoutingProfilePatch | null {
	if (!value || typeof value !== "object") return null;
	const {
		defaultRoute,
		routes,
		routeDescriptions,
		maxRouteShare,
		escalationLadder,
		decisions,
	} = value as Record<string, unknown>;
	const parsed = RoutingProfilePatchSchema.safeParse({
		defaultRoute,
		routes,
		routeDescriptions,
		maxRouteShare,
		escalationLadder,
		decisions,
	});
	return parsed.success &&
		(parsed.data.defaultRoute !== undefined ||
			parsed.data.routes?.length ||
			parsed.data.routeDescriptions !== undefined ||
			parsed.data.maxRouteShare !== undefined ||
			parsed.data.escalationLadder !== undefined ||
			parsed.data.decisions !== undefined)
		? parsed.data
		: null;
}

/** Whether `ref` names this offered route. A missing model or effort matches any. */
export function routeRefMatches(
	ref: RoutingRouteRef,
	route: { tool: string; model: string | null; effort: string | null },
) {
	return (
		ref.tool === route.tool &&
		(ref.model === null || ref.model === route.model) &&
		(ref.effort === null || ref.effort === route.effort)
	);
}

/** Routes are on unless the last preference that names them switches them off. */
export function routeEnabled(
	profile: RoutingProfile,
	route: { tool: string; model: string | null; effort: string | null },
) {
	let enabled = true;
	for (const preference of profile.routes)
		if (routeRefMatches(preference, route)) enabled = preference.enabled;
	return enabled;
}

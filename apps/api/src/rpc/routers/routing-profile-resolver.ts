import type {
	RoutingProfileState,
	RoutingProfileTarget,
} from "@tedix/api-contract/schemas/routing-profile";
import {
	applyRoutingProfilePatch,
	DEFAULT_ROUTING_PROFILE,
	readStoredRoutingProfilePatch,
} from "@tedix/api-contract/utils/routing-profile";
import {
	readRoutingProfileLayers,
	routingProfileScopes,
} from "@tedix/db/queries/routing-mode/profiles";
import type { BaseContext } from "../orpc";

type ProfileLayer = Awaited<
	ReturnType<typeof readRoutingProfileLayers>
>[number];

function applyProfileLayer(
	profile: typeof DEFAULT_ROUTING_PROFILE,
	layer: ProfileLayer,
) {
	const patch = readStoredRoutingProfilePatch(layer.patch);
	return patch ? applyRoutingProfilePatch(profile, patch) : profile;
}

/** The default route and route preferences for Work in this project and owner. */
export async function resolveRoutingProfileFor(
	db: Parameters<typeof readRoutingProfileLayers>[0],
	organizationId: string,
	projectId: string | null,
	ownerId: string | null,
) {
	const [organization, ...layers] = await readRoutingProfileLayers(
		db,
		organizationId,
		routingProfileScopes(organizationId, projectId, ownerId),
	);
	const organizationProfile = organization
		? applyProfileLayer(DEFAULT_ROUTING_PROFILE, organization)
		: DEFAULT_ROUTING_PROFILE;
	return {
		profile: layers.reduce(applyProfileLayer, organizationProfile),
		organizationProfile,
	};
}

export async function readRoutingProfile(
	db: BaseContext["db"],
	organizationId: string,
	scope: { scope: RoutingProfileTarget["scope"]; scopeId: string },
	canEdit: boolean,
): Promise<RoutingProfileState> {
	const scopes = routingProfileScopes(
		organizationId,
		scope.scope === "project" ? scope.scopeId : null,
		scope.scope === "owner" ? scope.scopeId : null,
	);
	const layers = await readRoutingProfileLayers(db, organizationId, scopes);
	const layer = layers.pop()!;
	const inherited = layers.reduce(applyProfileLayer, DEFAULT_ROUTING_PROFILE);
	const effective = applyProfileLayer(inherited, layer);
	return {
		inherited,
		effective,
		patch: readStoredRoutingProfilePatch(layer.patch),
		canEdit,
	};
}

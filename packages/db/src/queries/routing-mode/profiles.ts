import type {
	RoutingProfilePatch,
	RoutingProfileScope,
} from "@tedix/api-contract/schemas/routing-profile";
import { and, eq, lte } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { routingProfiles } from "../../schema/routing-mode";

type ProfileScope = { scope: RoutingProfileScope; scopeId: string };

export function routingProfileScopes(
	organizationId: string,
	projectId?: string | null,
	ownerId?: string | null,
): ProfileScope[] {
	return [
		{ scope: "organization", scopeId: organizationId },
		...(projectId ? [{ scope: "project" as const, scopeId: projectId }] : []),
		...(ownerId ? [{ scope: "owner" as const, scopeId: ownerId }] : []),
	];
}

/** Each scope's stored profile patch, widest first. */
export async function readRoutingProfileLayers(
	db: DbQueryClient,
	organizationId: string,
	scopes: ProfileScope[],
) {
	const settings = coreTable(db, routingProfiles);
	return Promise.all(
		scopes.map(async (scope) => {
			const [setting] = await db
				.select({ patch: settings.patch })
				.from(settings)
				.where(
					and(
						eq(settings.organizationId, organizationId),
						eq(settings.scope, scope.scope),
						eq(settings.scopeId, scope.scopeId),
					),
				);
			return { patch: setting?.patch ?? null };
		}),
	);
}

export async function saveRoutingProfile(
	db: DbQueryClient,
	organizationId: string,
	scope: ProfileScope,
	patch: RoutingProfilePatch | null,
	updatedAt: string,
) {
	const settings = coreTable(db, routingProfiles);
	await db
		.insert(settings)
		.values({ organizationId, ...scope, patch, updatedAt })
		.onConflictDoUpdate({
			target: [settings.organizationId, settings.scope, settings.scopeId],
			set: { patch, updatedAt },
			setWhere: lte(settings.updatedAt, updatedAt),
		});
}

import type { OsWorkspaceResourceAvailabilitySchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { WORKSPACE_CONNECTION_RESOURCE } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import type { z } from "zod";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/orpc";
import {
	type AvailabilityLookups,
	createWorkspaceResourceAvailabilityLookups,
	fetchPersonalToken,
	loadPersonalAccount,
	type PersonalLookup,
	resolveCanonicalToken,
} from "./os-workspace-resource-availability-lookups";

export { createWorkspaceResourceAvailabilityLookups };

export type WorkspaceResourceAvailability = z.infer<
	typeof OsWorkspaceResourceAvailabilitySchema
>;

type ResourceConnectionReference = {
	organizationId: string;
	providerId: string;
	connectionScope: "tenant" | "user";
	requiredScopes: string[];
	status: "active" | "removed";
	personalOwnerUserId?: string | null;
	connectionInstanceId?: string | null;
	resourceType?: string | null;
	providerResourceId?: string | null;
};

type AvailabilityDependencies = AvailabilityLookups & {
	now?: () => Date;
	/** The provider id of an organization app, looked up from its slug. */
	resolveAppProviderId?: (
		organizationId: string,
		appSlug: string,
	) => Promise<string | null | undefined>;
};

/**
 * A skill-linked app row (`tedix`/`connection`, named by the app slug). It
 * stands for the app's organization connection, so it is checked like one.
 */
function isAppConnectionLink(resource: ResourceConnectionReference): boolean {
	return (
		resource.providerId === WORKSPACE_CONNECTION_RESOURCE.providerId &&
		resource.resourceType === WORKSPACE_CONNECTION_RESOURCE.resourceType
	);
}

function unavailable(
	status: Exclude<WorkspaceResourceAvailability["status"], "available">,
	reason: string,
	checkedAt: string,
): WorkspaceResourceAvailability {
	return { status, reason, checkedAt };
}

function expirationIsExpiredOrInvalid(
	expiresAt: number | string | null | undefined,
	nowSeconds: number,
): boolean {
	if (expiresAt === undefined || expiresAt === null || expiresAt === 0)
		return false;
	if (typeof expiresAt === "string" && expiresAt.trim() === "") return true;
	const expiration = Number(expiresAt);
	return (
		!Number.isFinite(expiration) ||
		expiration < 0 ||
		(expiration > 0 && expiration <= nowSeconds)
	);
}

export async function resolveWorkspaceResourceAvailability(
	context: BaseContext,
	resource: ResourceConnectionReference,
	dependencies: AvailabilityDependencies = {},
): Promise<WorkspaceResourceAvailability> {
	const now = dependencies.now?.() ?? new Date();
	const checkedAt = now.toISOString();
	if (resource.status !== "active") {
		return unavailable(
			"not_executable",
			"This Workspace resource has been removed.",
			checkedAt,
		);
	}
	// Tedix resources and plain web links require no provider connection. An
	// app-connection link does: it is checked against its app below.
	const appLink = isAppConnectionLink(resource);
	if (
		resource.connectionScope === "tenant" &&
		((resource.providerId === "tedix" && !appLink) ||
			resource.providerId === "web")
	) {
		return { status: "available", reason: null, checkedAt };
	}
	try {
		if (resource.connectionScope === "user") {
			if (
				context.authType !== "user" ||
				context.tediId ||
				!resource.personalOwnerUserId ||
				resource.personalOwnerUserId !== context.user?.sub ||
				!resource.connectionInstanceId
			)
				return unavailable(
					"not_executable",
					"This personal resource requires its exact owner or an explicitly admitted background run.",
					checkedAt,
				);
			const personal: PersonalLookup = {
				ownerUserId: resource.personalOwnerUserId,
				connectionInstanceId: resource.connectionInstanceId,
				providerId: resource.providerId,
				requiredScopes: resource.requiredScopes,
			};
			const account = dependencies.resolvePersonalAccount
				? await dependencies.resolvePersonalAccount(personal)
				: await loadPersonalAccount(context, personal);
			if (!account?.tokenIds.length || !account.tokenSub)
				return unavailable(
					"missing_connection",
					"The selected personal account is disconnected.",
					checkedAt,
				);
			const token = dependencies.resolvePersonalToken
				? await dependencies.resolvePersonalToken(personal)
				: await fetchPersonalToken(context, personal);
			if (
				!token?.id ||
				!account.tokenIds.includes(token.id) ||
				token.tokenSub !== account.tokenSub ||
				resource.requiredScopes.some((scope) => !token.scopes?.includes(scope))
			)
				return unavailable(
					"missing_connection",
					"The exact personal account or required scopes changed.",
					checkedAt,
				);
			if (expirationIsExpiredOrInvalid(token.expiresAt, now.getTime() / 1000))
				return unavailable(
					"expired_connection",
					"The selected personal account has expired.",
					checkedAt,
				);
			return { status: "available", reason: null, checkedAt };
		}
		let providerId = resource.providerId;
		if (appLink) {
			const appProviderId = resource.providerResourceId
				? dependencies.resolveAppProviderId
					? await dependencies.resolveAppProviderId(
							resource.organizationId,
							resource.providerResourceId,
						)
					: await getAppBySlugForOrg(
							context.db,
							resource.providerResourceId,
							resource.organizationId,
						).then((app) => app?.slug ?? null)
				: null;
			if (!appProviderId) {
				return unavailable(
					"missing_connection",
					"The app this skill uses is no longer in the organization.",
					checkedAt,
				);
			}
			providerId = appProviderId;
		}
		const descopeTenantId = dependencies.resolveTenantId
			? await dependencies.resolveTenantId(resource.organizationId)
			: await getOrganizationDescopeTenantId(
					context.db,
					resource.organizationId,
				);
		if (!descopeTenantId) {
			return unavailable(
				"missing_connection",
				"The organization has no canonical connection tenant.",
				checkedAt,
			);
		}
		const userId = context.descopeUserId ?? context.user?.sub ?? null;
		const token = dependencies.resolveToken
			? await dependencies.resolveToken({
					descopeTenantId,
					providerId,
					connectionScope: resource.connectionScope,
					requiredScopes: resource.requiredScopes,
					userId,
				})
			: await resolveCanonicalToken(context, {
					descopeTenantId,
					providerId,
					connectionScope: resource.connectionScope,
					requiredScopes: resource.requiredScopes,
					userId,
				});
		if (!token) {
			return unavailable(
				"missing_connection",
				"Reconnect this app before using the Workspace resource.",
				checkedAt,
			);
		}
		if (
			expirationIsExpiredOrInvalid(
				token.expiresAt,
				Math.floor(now.getTime() / 1000),
			)
		) {
			return unavailable(
				"expired_connection",
				"The backing connection has expired and must be reconnected.",
				checkedAt,
			);
		}
		return { status: "available", reason: null, checkedAt };
	} catch (error) {
		console.error("[Workspace] resource connection check failed", {
			organizationId: resource.organizationId,
			providerId: resource.providerId,
			connectionScope: resource.connectionScope,
			exception: safeExceptionTopology(error),
		});
		return unavailable(
			"check_failed",
			"Connection availability could not be verified; execution is blocked.",
			checkedAt,
		);
	}
}

/** Check a list of resources with the fewest Descope round trips. */
export function resolveWorkspaceResourceAvailabilities(
	context: BaseContext,
	resources: ResourceConnectionReference[],
): Promise<WorkspaceResourceAvailability[]> {
	const lookups = createWorkspaceResourceAvailabilityLookups(context);
	return Promise.all(
		resources.map((resource) =>
			resolveWorkspaceResourceAvailability(context, resource, lookups),
		),
	);
}

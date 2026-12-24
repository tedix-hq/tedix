import { implement } from "@orpc/server";
import { imagesContract } from "@tedix/api-contract/contracts/images";
import { hasPermission, roleImpliesPermission } from "@tedix/auth/rbac";
import type { Permission } from "@tedix/auth/rbac-definitions";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { isOrganizationOffboarding } from "@tedix/db/queries/organizations/policy";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { getRequestOrganizationMembership } from "../org-membership";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

export type EntityType = "organization" | "app" | "tedi";

export const imagesOs = implement(imagesContract).$context<BaseContext>();
export const authOs = imagesOs.use(withAuth);

const IMAGE_AUTHORIZATION: Record<
	EntityType,
	{ permission: Permission; scope: string }
> = {
	organization: { permission: "settings:manage", scope: "apps:write" },
	app: { permission: "apps:update", scope: "apps:write" },
	tedi: { permission: "tedis:update", scope: "tedis:write" },
};

/**
 * Image writes span three RBAC resources, so a single static middleware would
 * either over-grant one entity type or deny legitimate callers for another.
 * Authorize against the entity discriminator before ownership is evaluated.
 */
export function assertEntityImageAuthorization(
	context: BaseContext,
	entityType: EntityType,
): void {
	const required = IMAGE_AUTHORIZATION[entityType];
	assertAuthorization(context, required.permission, required.scope);
}

export function assertPlatformImageAuthorization(context: BaseContext): void {
	assertAuthorization(context, "platform:admin", "platform:admin");
}

function assertAuthorization(
	context: BaseContext,
	permission: Permission,
	requiredScope: string,
): void {
	if (context.authType === "service-binding") {
		return;
	}

	if (context.authType === "user") {
		const permitted =
			Boolean(context.user && hasPermission(context.user, permission)) ||
			Boolean(
				context.userRole &&
				roleImpliesPermission([context.userRole], permission),
			);
		if (permitted) return;
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Insufficient permissions. Required: ${permission}`,
		);
	}

	if (context.authType === "apikey") {
		const scopes = context.apiKey?.scopes ?? [];
		if (scopes.includes("platform:admin") || hasScope(scopes, requiredScope)) {
			return;
		}
	} else if (context.authType === "m2m") {
		const scopes =
			context.serviceAccount?.scope?.split(/\s+/).filter(Boolean) ?? [];
		if (scopes.includes("platform:admin") || hasScope(scopes, requiredScope)) {
			return;
		}
	} else if (
		context.authType === "tedi" &&
		context.tediScopes?.includes(requiredScope)
	) {
		return;
	}

	throw createError(ErrorCodes.FORBIDDEN, `Scope '${requiredScope}' required`);
}

/** Return the authorized target scope, independent of the current org for users. */
export async function authorizeEntityImage(
	context: BaseContext,
	entityType: EntityType,
	entityId: string,
): Promise<string> {
	const { db, organizationId } = context;
	if (entityType === "organization" && context.authType === "user") {
		const member =
			context.userId || context.user?.sub
				? await getRequestOrganizationMembership(
						context,
						entityId,
						context.user?.sub ?? "",
						{ canonicalUserId: context.userId, fallbackToSubject: false },
					)
				: undefined;
		if (
			!member ||
			member.status !== "active" ||
			!["owner", "admin"].includes(member.role)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Organization owner or admin membership required",
			);
		}
		const organization = await getOrganizationById(db, entityId);
		if (!organization || isOrganizationOffboarding(organization.metadata)) {
			throw createError(ErrorCodes.FORBIDDEN, "Organization access denied");
		}
		return entityId;
	}
	assertEntityImageAuthorization(context, entityType);
	if (!organizationId) {
		throw createError(ErrorCodes.FORBIDDEN, "Organization context required");
	}

	switch (entityType) {
		case "organization": {
			if (entityId !== organizationId) {
				throw createError(ErrorCodes.FORBIDDEN, "Organization access denied");
			}
			break;
		}
		case "app": {
			const app = await getAppByIdForOrganization(db, entityId, organizationId);
			if (!app) {
				throw createError(ErrorCodes.FORBIDDEN, "App access denied");
			}
			break;
		}
		case "tedi": {
			const tedi = await getTediByIdForOrganization(
				db,
				entityId,
				organizationId,
			);
			if (!tedi) {
				throw createError(ErrorCodes.FORBIDDEN, "Tedi access denied");
			}
			break;
		}
	}
	return organizationId;
}

import {
	countOrganizations as countOrganizationsDb,
	isSlugAvailable as checkSlugAvailable,
	getOrganizationById,
	getOrganizationBySlug,
	listOrganizations as listOrganizationsDb,
} from "@tedix/db/queries/organizations/records";
import {
	canCreateApp as canCreateAppDb,
	getOrganizationFeatures,
} from "@tedix/db/queries/organizations/features";
import { listOrganizationWidgetQuotaStatus as listOrganizationWidgetQuotaStatusDb } from "@tedix/db/queries/organizations/widget-quota";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { canResumeOrganizationSlug } from "./organization-create";
import {
	authedOrganizationsOs,
	requireOrganizationAccess,
	mapOrgToContract,
} from "./organizations-base";

/**
 * Contract-based list procedure implementation
 *
 * SECURITY: This endpoint lists ALL organizations in the database.
 * Restricted to platform-admin user JWTs. Machine principals and ordinary
 * tenant users are blocked to prevent cross-organization enumeration.
 */
export const listOrganizations = authedOrganizationsOs.list
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		// Block API keys and M2M tokens - only allow user JWT
		if (context.authType !== "user") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This endpoint requires user authentication. Use /organizations/listMine for API key access.",
			);
		}

		const { db } = context;
		const { limit = 50, offset = 0 } = input;

		const [orgs, total] = await Promise.all([
			listOrganizationsDb(db, { limit, offset }),
			countOrganizationsDb(db),
		]);

		return {
			data: orgs.map((org) => ({
				id: org.id,
				name: org.name,
				slug: org.slug,
				logoUrl: org.logoUrl,
				appsCount: org.appsCount,
				createdAt: org.createdAt,
			})),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + orgs.length < total,
			},
		};
	});

/**
 * Platform-operator drift read. Unlike `list`, machine principals holding
 * platform:admin (a background tedi run) are admitted: the projection carries
 * only the widget turn quota, never a general organization inventory.
 */
export const listWidgetQuotaStatus = authedOrganizationsOs.listWidgetQuotaStatus
	.use(AUTHZ.platformAdmin)
	.handler(async ({ context }) => ({
		organizations: await listOrganizationWidgetQuotaStatusDb(context.db),
	}));

/**
 * Contract-based get procedure implementation
 */
export const getOrganization = authedOrganizationsOs.get
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId } = input;

		requireOrganizationAccess(context, organizationId);

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		return mapOrgToContract(org);
	});

/**
 * Contract-based getBySlug procedure implementation
 */
export const getOrganizationBySlugContract = authedOrganizationsOs.getBySlug
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { slug } = input;

		const org = await getOrganizationBySlug(db, slug);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}
		requireOrganizationAccess(context, org.id);

		return mapOrgToContract(org);
	});

/**
 * Contract-based getFeatures procedure implementation
 */
export const getFeaturesContract = authedOrganizationsOs.getFeatures
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId } = input;

		requireOrganizationAccess(context, organizationId);

		const features = await getOrganizationFeatures(db, organizationId);
		if (!features) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		return features;
	});

/**
 * Contract-based canCreateApp procedure implementation
 */
export const canCreateAppContract = authedOrganizationsOs.canCreateApp
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId } = input;

		requireOrganizationAccess(context, organizationId);

		return canCreateAppDb(db, organizationId);
	});

/**
 * Contract-based isSlugAvailable procedure implementation
 */
export const isSlugAvailableContract = authedOrganizationsOs.isSlugAvailable
	// Availability is safe for every signed-in user; machine callers must at
	// least carry the ordinary organization-read scope.
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Slug availability is intentionally role-free metadata for authenticated human users.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { slug } = input;

		const available =
			(await checkSlugAvailable(db, slug)) ||
			(await canResumeOrganizationSlug(context, slug));
		return { available };
	});

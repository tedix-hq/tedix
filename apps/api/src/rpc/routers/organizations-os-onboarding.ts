import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { installDefaultWorkApps } from "../../services/default-work-apps";
import { getDescopeManagement } from "../../lib/descope-management";
import type { JWTPayload } from "@tedix/auth/types";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import {
	isSlugAvailable as checkSlugAvailable,
	getOrganizationById,
	updateOrganization,
} from "@tedix/db/queries/organizations/records";
import {
	ensureOrganizationUnifiedGateway,
	renameOrganizationUnifiedGateway,
} from "../../lib/organization-mcp-gateway";
import { OrganizationGatewaySlugConflictError } from "../../lib/organization-mcp-gateway-slug";
import { autoProvisionFirstTedi } from "../../lib/tedi-provisioning";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { requestCorrelation } from "../request-correlation";
import { SELF_SERVICE_TENANT_PREFIX } from "./organization-create";
import {
	hasDescopeOwnerRoles,
	renameDescopeTenant,
} from "./organizations-descope-membership";
import { authedOrganizationsOs, mapOrgToContract } from "./organizations-base";

/**
 * Enable an existing owned organization, including account-level first run.
 *
 * The apex launcher intentionally has no selected organization, so ordinary
 * `organizations.update` cannot authorize this call through context.orgId.
 * This procedure instead binds the write to the signed-in human's active D1
 * owner membership. It can only enable an organization the caller already
 * owns; hostname routing remains fail-closed until this write succeeds.
 */
export const completeOsOnboardingContract =
	authedOrganizationsOs.completeOsOnboarding
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"The handler proves active organization ownership from the signed-in human subject before enabling its OS origin.",
				},
				"apps:write",
			),
		)
		.handler(async ({ input, context }) => {
			const { db, user } = context as BaseContext & { user?: JWTPayload };
			const userId = user?.sub;
			if (!user || !userId || context.authType !== "user") {
				throw createError(
					ErrorCodes.UNAUTHORIZED,
					"User authentication required",
				);
			}

			// Only call-site labels and redacted exception details reach the log.
			const logStepFailure = (step: string, error: unknown) =>
				console.error("[Organizations] OS onboarding step failed", {
					event: "organization.os_onboarding_step_failed",
					step,
					...requestCorrelation(context.headers),
					exception: safeExceptionTopology(error),
				});
			const runStep = async <T>(step: string, run: () => T | Promise<T>) => {
				try {
					return await run();
				} catch (error) {
					logStepFailure(step, error);
					throw error;
				}
			};

			const existing = await runStep("load_organization", () =>
				getOrganizationById(db, input.organizationId),
			);
			if (!existing) {
				throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
			}
			const membership = await runStep("load_owner_membership", () =>
				getMemberByUserId(db, input.organizationId, userId),
			);
			if (membership?.status !== "active" || membership.role !== "owner") {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an active organization owner can complete Tedix OS onboarding",
				);
			}
			if (!existing.descopeTenantId) {
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Organization identity provisioning is incomplete. Retry onboarding after the Descope tenant is available.",
				);
			}
			const mgmt = await runStep("load_identity_provider", () =>
				getDescopeManagement(context.env),
			);
			if (existing.descopeTenantId.startsWith(SELF_SERVICE_TENANT_PREFIX)) {
				const providerUser = await runStep("load_provider_owner", () =>
					mgmt?.management.user.loadByUserId(userId),
				);
				const roles =
					providerUser?.ok && providerUser.data?.userId === userId
						? providerUser.data.userTenants?.find(
								(tenant) => tenant.tenantId === existing.descopeTenantId,
							)?.roleNames
						: undefined;
				if (!hasDescopeOwnerRoles(roles)) {
					throw createError(
						ErrorCodes.SERVICE_UNAVAILABLE,
						"Organization identity setup is incomplete. Retry creating it with the original URL.",
					);
				}
			}

			// The gateway assignment created below is tedi-backed. Provision the
			// organization's default worker first so a brand-new tenant can delegate
			// and park Home write approvals immediately after onboarding.
			try {
				await autoProvisionFirstTedi(
					db,
					context.env,
					input.organizationId,
					user.name,
					userId,
				);
			} catch (error) {
				logStepFailure("provision_default_tedi", error);
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace tedi provisioning is incomplete. Please retry onboarding.",
				);
			}

			if (input.slug !== existing.slug) {
				const available = await runStep("check_organization_slug", () =>
					checkSlugAvailable(db, input.slug, input.organizationId),
				);
				if (!available) {
					throw createError(
						ErrorCodes.CONFLICT,
						`Organization URL "${input.slug}.os.tedix.dev" is already taken`,
					);
				}
			}

			const existingGateway = (
				await runStep("load_gateway", () =>
					getOrganizationAggregatorGateways(db, [input.organizationId]),
				)
			).get(input.organizationId);
			let gateway;
			try {
				// Enabling OS must preserve an older gateway's address. Only a
				// deliberate organization rename should move it to a new handle.
				gateway =
					(input.slug !== existing.slug
						? await renameOrganizationUnifiedGateway(db, context.env, {
								organizationId: input.organizationId,
								organizationName: input.name,
								currentGatewaySlug: existingGateway?.slug,
								nextOrganizationSlug: input.slug,
							})
						: null) ??
					(await ensureOrganizationUnifiedGateway(db, context.env, {
						organizationId: input.organizationId,
						organizationName: input.name,
						organizationSlug: input.slug,
						gatewaySlug:
							input.slug === existing.slug ? existingGateway?.slug : undefined,
					}));
			} catch (error) {
				if (error instanceof OrganizationGatewaySlugConflictError) {
					throw createError(ErrorCodes.CONFLICT, error.message);
				}
				logStepFailure("provision_gateway", error);
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace gateway provisioning is incomplete. Please retry onboarding.",
				);
			}

			// Enabling OS without a rename needs no provider display-name write.
			// Personal tenants can already have a different, unique provider name.
			if (mgmt && input.name !== existing.name) {
				const tenantId = existing.descopeTenantId;
				await runStep("rename_provider_tenant", () =>
					renameDescopeTenant(mgmt, { name: input.name, tenantId }),
				);
			}

			await runStep("install_default_work_apps", () =>
				installDefaultWorkApps(db, input.organizationId, {
					kind: "user",
					id: userId,
				}),
			);
			const updated = await runStep("enable_os", () =>
				updateOrganization(db, input.organizationId, {
					name: input.name,
					slug: input.slug,
					features: {
						...existing.features,
						os: true,
					},
				}),
			);

			await runStep("record_onboarding_audit", async () => {
				const { emitAuditEvent, auditActor } = await import("../audit-helpers");
				const actor = auditActor(context);
				await emitAuditEvent(db, {
					organizationId: input.organizationId,
					actorId: actor.actorId,
					actorType: actor.actorType,
					action: "organization.os_onboarding_completed",
					resourceType: "organization",
					resourceId: input.organizationId,
					metadata: {
						...actor.actorMetadata,
						name: input.name,
						slug: input.slug,
						gatewayAppId: gateway.appId,
						gatewaySlug: gateway.gatewaySlug,
						descopeResourceId: gateway.descopeResourceId,
					},
					ipAddress: context.headers.get("CF-Connecting-IP"),
					userAgent: context.headers.get("User-Agent"),
				});
			});

			return runStep("map_organization_result", () =>
				mapOrgToContract(updated),
			);
		});

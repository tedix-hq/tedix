import { assertDescopeOk } from "@tedix/auth/descope";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	getOrganizationById,
	retireOrganization,
	updateOrganization,
} from "@tedix/db/queries/organizations/records";
import { getDescopeManagement } from "../../lib/descope-management";
import { deleteOrganizationWorkspaceDocuments } from "../../services/deletion-inventory";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { requireStepUp } from "../step-up";
import {
	authedOrganizationsOs,
	mapOrgToContract,
	requireOrganizationAccess,
} from "./organizations-base";
import { deleteOrganizationAppsForRetirement } from "./organizations-retirement-apps";

/**
 * Phase 1 of two-phase offboarding — mark org cancelled.
 *
 * Reversible until phase 2 (retirement) fires. Stamps `metadata.cancelledAt` so
 * the retirement handler can compute grace-period elapsed time without a new
 * column. Audits as a platform-admin op when invoked cross-org.
 */
export const cancelOrganizationContract = authedOrganizationsOs.cancel
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires tenant ownership or platform authority before cancelling an organization.",
			},
			"platform:admin",
		),
	)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, reason } = input;

		if (!isPlatformPrincipal(context)) {
			requireOrganizationAccess(context, organizationId);
			const role = context.userRole;
			if (role !== "owner") {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only organization owners can cancel organizations",
				);
			}
		}

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		const now = new Date().toISOString();
		const existingMetadata =
			(org.metadata as Record<string, unknown> | null) ?? {};
		const updated = await updateOrganization(db, organizationId, {
			metadata: {
				...existingMetadata,
				cancelledAt: now,
				cancelReason: reason ?? null,
			} as typeof org.metadata,
		});

		const { emitAuditEvent, auditActor } = await import("../audit-helpers");
		const actor = auditActor(context);
		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "organization.cancelled",
			resourceType: "organization",
			resourceId: organizationId,
			metadata: { ...actor.actorMetadata, reason, cancelledAt: now },
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});

		return mapOrgToContract(updated);
	});

const ORG_OFFBOARDING_GRACE_DAYS = 14;

export const deleteOrganizationContract = authedOrganizationsOs.delete
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires platform authority or tenant ownership, with step-up for tenant retirement.",
			},
			"platform:admin",
		),
	)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, force } = input;

		requireForceDeleteAuthority(context, force);

		// Platform-admin principals (User JWT with platform-admin role, or API key
		// with platform:admin scope) can retire any org. Required for offboarding
		// scripts that wind down a customer org from a Tedix-org automation key.
		if (!isPlatformPrincipal(context)) {
			requireOrganizationAccess(context, organizationId);

			// Require owner for retirement (scoped callers only — platform-admin bypasses)
			const role = context.userRole;
			if (role !== "owner") {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only organization owners can retire organizations",
				);
			}

			requireStepUp(context, "Retiring an organization");
		}

		const org = await getOrganizationById(db, organizationId);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}
		const alreadyRetired = Boolean(
			(org.metadata as { retiredAt?: string } | null)?.retiredAt,
		);
		if (alreadyRetired && !force) {
			return { success: true as const };
		}

		// Two-phase offboarding: require force=true OR org cancelled >= grace period.
		// Without this gate, a single mis-clicked offboard removes tenant access.
		if (!force) {
			const cancelledAt = (org.metadata as { cancelledAt?: string } | null)
				?.cancelledAt;
			if (!cancelledAt) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Organization must be cancelled first (call /organizations/${organizationId}/cancel) or pass force=true.`,
				);
			}
			const cancelledDate = new Date(cancelledAt);
			const graceMs = ORG_OFFBOARDING_GRACE_DAYS * 24 * 60 * 60 * 1000;
			if (Date.now() - cancelledDate.getTime() < graceMs) {
				const remainingDays = Math.ceil(
					(graceMs - (Date.now() - cancelledDate.getTime())) /
						(24 * 60 * 60 * 1000),
				);
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Grace period not elapsed — ${remainingDays} day(s) remaining. Pass force=true to override.`,
				);
			}
		}

		const { emitAuditEvent, auditActor } = await import("../audit-helpers");
		const actor = auditActor(context);

		const deletedAppCount = await deleteOrganizationAppsForRetirement(
			context,
			organizationId,
		);

		// Forced replay repairs apps left by older retirement implementations.
		if (alreadyRetired) {
			await emitAuditEvent(db, {
				organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "organization.retirement_apps_deleted",
				resourceType: "organization",
				resourceId: organizationId,
				metadata: {
					...actor.actorMetadata,
					force,
					deletedAppCount,
				},
			});
			return { success: true as const };
		}

		await deleteOrganizationWorkspaceDocuments(context.env, organizationId);

		// Keep retirement retryable until the linked tenant is deleted.
		if (org.descopeTenantId) {
			const mgmt = getDescopeManagement(context.env, true);
			assertDescopeOk(
				await mgmt.management.tenant.delete(org.descopeTenantId),
				"tenant.delete",
			);
		}

		const retiredAt = new Date().toISOString();
		const retired = await retireOrganization(db, {
			id: organizationId,
			retiredAt,
			retiredBy: actor.actorId,
			features: { ...org.features, os: false },
			metadata: {
				...((org.metadata as Record<string, unknown> | null) ?? {}),
				retiredAt,
				retiredSlug: org.slug,
				memoryRetained: true,
			},
		});
		if (!retired) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Organization was retired concurrently by another request",
			);
		}

		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "organization.retired",
			resourceType: "organization",
			resourceId: organizationId,
			metadata: {
				...actor.actorMetadata,
				force,
				deletedAppCount,
				descopeTenantId: org.descopeTenantId ?? null,
				retiredAt,
				retiredSlug: org.slug,
				memoryRetained: true,
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});

		return { success: true as const };
	});

export function requireForceDeleteAuthority(
	context: BaseContext,
	force: boolean,
): void {
	if (force && !isPlatformPrincipal(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"force=true requires platform-admin authority",
		);
	}
}

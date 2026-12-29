import { assertDescopeOk } from "@tedix/auth/descope";
import {
	getMemberByCanonicalUserId,
	getMemberByUserId,
} from "@tedix/db/queries/member-reads";
import {
	countActiveOrganizationOwners,
	leaveOrganizationMembership,
} from "@tedix/db/queries/organization-members";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getDescopeManagement } from "../../lib/descope-management";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { createError, ErrorCodes, type BaseContext } from "../orpc";
import { isPersonInTedix, withAuthorization } from "../orpc-authorization";
import { authedOrganizationsOs } from "./organizations-base";

function readOwnMembership(
	context: BaseContext,
	organizationId: string,
	subject: string,
) {
	const direct = { direct: true };
	return context.oidcScopes
		? getMemberByCanonicalUserId(context.db, organizationId, subject, direct)
		: getMemberByUserId(context.db, organizationId, subject, direct);
}

export const leaveMembershipContract = authedOrganizationsOs.leaveMembership
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a signed-in person may end their own active human membership after confirmation.",
			},
			"profile",
		),
	)
	.handler(async ({ input: { organizationId, confirmed }, context }) => {
		const subject = context.user?.sub;
		if (!subject || !isPersonInTedix(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only you can leave your organization from Tedix.",
			);
		}

		const { db } = context;
		const member = await readOwnMembership(context, organizationId, subject);
		if (
			member?.kind !== "human" ||
			member.status !== "active" ||
			!member.userId
		) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"You do not have an active membership in this organization.",
			);
		}
		const organization = await getOrganizationById(db, organizationId);
		if (!organization)
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found.");
		if (organization.type === "personal") return { status: "personal" };
		if (
			member.role === "owner" &&
			(await countActiveOrganizationOwners(db, organizationId)) <= 1
		) {
			return { status: "last_owner" };
		}
		if (!confirmed) return { status: "ready" };

		const tenantId = organization.descopeTenantId;
		const providerSubject = context.oidcScopes ? member.descopeUserId : subject;
		const management =
			tenantId && providerSubject
				? getDescopeManagement(context.env, true)
				: null;
		const left = await leaveOrganizationMembership(db, {
			organizationId,
			memberId: member.id,
			userId: member.userId,
		});
		if (!left) {
			const current = await readOwnMembership(context, organizationId, subject);
			if (
				current?.id === member.id &&
				current.status === "active" &&
				current.role === "owner"
			) {
				return { status: "last_owner" };
			}
			throw createError(
				ErrorCodes.CONFLICT,
				"Your membership changed. Reload the list and try again.",
			);
		}

		// Keep the inactive row so a still-valid tenant token cannot recover
		// access. The existing membership reconciliation can retry provider
		// removal if Descope is temporarily unavailable.
		let providerSyncPending = false;
		if (management && tenantId && providerSubject) {
			try {
				assertDescopeOk(
					await management.management.user.removeTenant(
						providerSubject,
						tenantId,
					),
					"user.removeTenant",
				);
			} catch (error) {
				providerSyncPending = true;
				console.error("[Organizations] Departure provider sync failed", {
					exception: safeExceptionTopology(error),
				});
			}
		}
		const actor = auditActor({ ...context, userId: member.userId });
		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.left",
			resourceType: "organization_member",
			resourceId: member.id,
			metadata: { ...actor.actorMetadata, providerSyncPending },
		});
		return { status: providerSyncPending ? "provider_pending" : "left" };
	});

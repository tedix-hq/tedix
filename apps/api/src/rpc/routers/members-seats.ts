import { assertDescopeOk } from "@tedix/auth/descope";
import { getMemberByIdForOrganization } from "@tedix/db/queries/member-reads";
import {
	setMemberIdentity,
	suspendBrowserAgentSeat,
} from "@tedix/db/queries/member-seats";
import { getDescopeManagement } from "../../lib/descope-management";
import {
	assertCanManageTarget,
	requireAdminOrOwner,
} from "../../lib/member-roles";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { authedMembersOs, formatMemberResponse } from "./members-common";
import { requireOrganizationAccess } from "./members-guards";

export const setMemberIdentityContract = authedMembersOs.setMemberIdentity
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		requireAdminOrOwner(context);
		const member = await getMemberByIdForOrganization(context.db, {
			organizationId: input.organizationId,
			memberId: input.memberId,
		});
		if (!member) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Member not found in this organization",
			);
		}
		assertCanManageTarget(context, member.role);
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.identity_requested",
			resourceType: "organization_member",
			resourceId: member.id,
			metadata: { ...actor.actorMetadata, ...input.identity },
		});
		const updated = await setMemberIdentity(
			context.db,
			input.organizationId,
			input.memberId,
			input.identity,
		);
		if (!updated)
			throw createError(
				ErrorCodes.CONFLICT,
				"Choose an active member or viewer and a different active human in this organization",
			);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.identity_set",
			resourceType: "organization_member",
			resourceId: member.id,
			metadata: {
				...actor.actorMetadata,
				kind: updated.kind,
				representedUserId: updated.representedUserId,
			},
		});
		return { data: formatMemberResponse(updated) };
	});

export const suspendAgentSeatContract = authedMembersOs.suspendAgentSeat
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The query requires an active human seat owner or organization admin in this organization.",
			},
			"team:write",
		),
	)
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		if (
			context.authType !== "user" ||
			!context.userId ||
			context.browserAgentSeat
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a human seat owner or organization admin can suspend an agent",
			);
		const seat = await suspendBrowserAgentSeat(context.db, {
			...input,
			actorUserId: context.userId,
		});
		if (!seat)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"No agent seat managed by this person in this organization",
			);
		const actor = auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.agent_suspended",
			resourceType: "organization_member",
			resourceId: seat.id,
			metadata: {
				...actor.actorMetadata,
				representedUserId: seat.representedUserId,
			},
		});
		// Keep the membership disabled if provider revocation fails. Repeating
		// suspension retries revocation without reopening the seat.
		if (!seat.descopeUserId)
			throw createError(
				ErrorCodes.CONFLICT,
				"Agent suspended, but no provider identity is linked to revoke its sessions",
			);
		const mgmt = getDescopeManagement(context.env, true);
		assertDescopeOk(
			await mgmt.management.user.logoutUserByUserId(seat.descopeUserId),
			"user.logoutUserByUserId",
		);
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.agent_sessions_revoked",
			resourceType: "organization_member",
			resourceId: seat.id,
			metadata: {
				...actor.actorMetadata,
				representedUserId: seat.representedUserId,
			},
		});
		return { data: formatMemberResponse(seat) };
	});

import { isAgentMemberKind } from "@tedix/api-contract/schemas/browser-agent-seat";
import { assertDescopeOk } from "@tedix/auth/descope";
import {
	ASSIGNABLE_ROLES,
	isTenantGrantablePermission,
	PERMISSION_METADATA,
	ROLE_METADATA,
	ROLE_PERMISSION_GRANTS,
	TENANT_GRANTABLE_PERMISSIONS,
} from "@tedix/auth/rbac";
import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	getMemberByIdForOrganization,
	listMemberRepresentatives,
	listTedisByMemberDescopeUserIds,
} from "@tedix/db/queries/member-reads";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import {
	removeMember as removeMemberD1,
	setMemberPermissions as setMemberPermissionsD1,
	updateMemberRole as updateMemberRoleD1,
} from "@tedix/db/queries/organization-members";
import {
	CAPABILITY_SCOPE_METADATA,
	CAPABILITY_SCOPES,
} from "@tedix/mcp-shared/auth/scopes";
import { getDescopeManagement } from "../../lib/descope-management";
import {
	assertCanManageTarget,
	requireAdminOrOwner,
} from "../../lib/member-roles";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { descopeTenantRolesForMemberRole } from "../../services/membership-reconciliation";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	authedMembersOs,
	formatMemberResponse,
	getDescopeTenantId,
	requireOrganizationAccess,
} from "./members-common";
import {
	acceptInvitationContract,
	inviteMemberContract,
} from "./members-invitations";
import {
	getMembershipReconciliationContract,
	repairMembershipContract,
} from "./members-reconciliation";
import {
	setMemberIdentityContract,
	suspendAgentSeatContract,
} from "./members-seats";

/** A pending invitation has not yet been bound to a provider subject. */
function hasResolvedDescopeUserId(value: string): boolean {
	return value.length > 0 && !value.startsWith("pending:");
}

/** Only a real image reference is an avatar; a tedi's emoji glyph is not a URL. */
function isAvatarUrl(value: string | null): value is string {
	return value !== null && /^(?:https?:\/\/|data:image\/)/i.test(value);
}

/**
 * Resolve each member's display identity from data: the represented person's
 * name for an external agent, and for a tedi-backed membership (same Descope
 * subject as a live tedi) the tedi's own avatar. A person keeps their profile
 * picture; an external agent keeps the avatar stored on its row.
 */
async function resolveMemberIdentities(
	db: BaseContext["db"],
	organizationId: string,
	members: Awaited<ReturnType<typeof getMembersByOrganization>>,
) {
	const representatives = await listMemberRepresentatives(
		db,
		organizationId,
		members.flatMap((member) =>
			isAgentMemberKind(member.kind) && member.representedUserId
				? [member.representedUserId]
				: [],
		),
	);
	const names = new Map(
		representatives.map((person) => [
			person.userId,
			person.name || person.email,
		]),
	);
	const tedisBySubject = new Map(
		(
			await listTedisByMemberDescopeUserIds(
				db,
				organizationId,
				members.flatMap((member) =>
					!isAgentMemberKind(member.kind) ? [member.descopeUserId] : [],
				),
			)
		).flatMap((tedi) =>
			tedi.descopeUserId ? [[tedi.descopeUserId, tedi] as const] : [],
		),
	);
	return members.map((member) => {
		const tedi = !isAgentMemberKind(member.kind)
			? tedisBySubject.get(member.descopeUserId)
			: undefined;
		return formatMemberResponse({
			...member,
			representedUserName: names.get(member.representedUserId) ?? null,
			tediId: tedi?.tediId ?? null,
			avatarUrl:
				tedi && isAvatarUrl(tedi.avatar) ? tedi.avatar : member.avatarUrl,
		});
	});
}

/**
 * Contract-based list members procedure
 */
export const listMembersContract = authedMembersOs.listMembers
	.use(withAuthorization("team:read", "team:read"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, limit, offset, status, role } = input;

		await requireOrganizationAccess(context, organizationId);

		// Get members from D1
		const members = await getMembersByOrganization(db, organizationId, {
			limit,
			offset,
			status,
			role,
		});

		// Count total members (for pagination)
		const allMembers = await getMembersByOrganization(db, organizationId, {
			status,
			role,
		});
		const total = allMembers.length;

		return {
			data: await resolveMemberIdentities(db, organizationId, members),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + limit < total,
			},
		};
	});

/**
 * Contract-based get member procedure
 */
export const getMemberContract = authedMembersOs.getMember
	.use(withAuthorization("team:read", "team:read"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, memberId } = input;

		await requireOrganizationAccess(context, organizationId);

		// Get member from D1
		const member = await getMemberByIdForOrganization(db, {
			organizationId,
			memberId,
		});
		if (!member) {
			throw createError(ErrorCodes.NOT_FOUND, "Member not found");
		}

		const [resolved] = await resolveMemberIdentities(db, organizationId, [
			member,
		]);
		return { data: resolved! };
	});

export const listRolesContract = authedMembersOs.listRoles
	.use(withAuthorization("team:read", "team:read"))
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		return {
			data: ASSIGNABLE_ROLES.map((role) => ({
				role,
				label: ROLE_METADATA[role].label,
				description: ROLE_METADATA[role].description,
				responsibility: ROLE_METADATA[role].responsibility,
				permissions: [...ROLE_PERMISSION_GRANTS[role]],
			})),
		};
	});

export const listPermissionsContract = authedMembersOs.listPermissions
	.use(withAuthorization("team:read", "team:read"))
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		return {
			data: TENANT_GRANTABLE_PERMISSIONS.map((permission) => ({
				permission,
				...PERMISSION_METADATA[permission],
			})),
		};
	});

export const listCapabilityScopesContract = authedMembersOs.listCapabilityScopes
	.use(withAuthorization("team:read", "team:read"))
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		return {
			data: CAPABILITY_SCOPES.map((scope) => ({
				scope,
				...CAPABILITY_SCOPE_METADATA[scope],
			})),
		};
	});

/**
 * Contract-based update member role procedure
 */
export const updateMemberRoleContract = authedMembersOs.updateMemberRole
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, memberId, role } = input;

		// Require admin/owner role
		await requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);

		// Owner is deliberately a platform-control-plane operation. Tenant admins
		// and org_admin tedis can manage their own team, but cannot mint another
		// owner; a verified platform principal can add an owner without demoting
		// the existing one. D1 supports multiple active owners and the existing
		// last-owner invariant protects later demotions/removals.
		if (role === "owner" && !isPlatformPrincipal(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a platform principal can assign an additional organization owner.",
			);
		}

		// Get member from D1
		const member = await getMemberByIdForOrganization(db, {
			organizationId,
			memberId,
		});
		if (!member) {
			throw createError(ErrorCodes.NOT_FOUND, "Member not found");
		}

		// Cannot act on a member who outranks you (an admin must not modify an owner).
		assertCanManageTarget(context, member.role);

		const descopeTenantId = await getDescopeTenantId(db, organizationId);
		const needsDescopeSync =
			Boolean(descopeTenantId) &&
			hasResolvedDescopeUserId(member.descopeUserId);
		const mgmt = needsDescopeSync ? getDescopeManagement(context.env) : null;
		if (needsDescopeSync && !mgmt) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Descope role synchronization is unavailable; member role was not changed",
			);
		}

		// D1 is primary, but a failed provider sync must not look like full success.
		// Retrying the same role reconciles a partial update without changing scope.
		const updated = await updateMemberRoleD1(
			db,
			organizationId,
			memberId,
			role,
		);
		if (!updated) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot demote the last owner. Assign another owner first.",
			);
		}
		if (mgmt && descopeTenantId) {
			let synced;
			try {
				synced = await mgmt.management.user.setTenantRoles(
					member.descopeUserId,
					descopeTenantId,
					descopeTenantRolesForMemberRole(role),
				);
			} catch (error) {
				console.error("[Teams] Descope member role sync threw", {
					exception: safeExceptionTopology(error),
				});
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Member role changed in Tedix but Descope synchronization failed; retry the same role",
				);
			}
			if (!synced.ok) {
				console.error("[Teams] Descope member role sync failed:", {
					code: synced.error?.errorCode,
				});
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Member role changed in Tedix but Descope synchronization failed; retry the same role",
				);
			}
		}

		return {
			data: formatMemberResponse(updated),
		};
	});

/**
 * Contract-based set member permissions procedure.
 *
 * Replaces the additive grants layered on a member's role. PUT semantics: the
 * request carries the complete desired list and an empty array clears every
 * override, so a caller never has to read-modify-write to revoke one.
 *
 * The escalation boundary is `TENANT_GRANTABLE_PERMISSIONS` — exactly what the
 * `owner` role itself holds — so a tenant administrator can never mint
 * `platform:admin` or `catalog:manage` through this path. Enforced on write
 * here, and again on read in `userHoldsPermission`, so a row written by any
 * other path stays inert.
 */
export const setMemberPermissionsContract = authedMembersOs.setMemberPermissions
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, memberId, permissions } = input;

		await requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);

		const member = await getMemberByIdForOrganization(db, {
			organizationId,
			memberId,
		});
		if (!member) {
			throw createError(ErrorCodes.NOT_FOUND, "Member not found");
		}

		// An admin must not edit an owner's authority.
		assertCanManageTarget(context, member.role);

		const forbidden = permissions.filter(
			(permission) => !isTenantGrantablePermission(permission),
		);
		if (forbidden.length > 0) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Cannot grant permissions beyond the owner role: ${forbidden.join(", ")}`,
			);
		}

		const deduped = [...new Set(permissions)].sort();
		const updated = await setMemberPermissionsD1(db, memberId, deduped);

		const actor = auditActor(context);
		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.permissions_set",
			resourceType: "organization_member",
			resourceId: memberId,
			metadata: {
				...actor.actorMetadata,
				email: member.email,
				role: member.role,
				previous: member.customPermissions ?? [],
				granted: deduped,
			},
		});

		return { data: formatMemberResponse(updated) };
	});

/**
 * Contract-based remove member procedure
 */
export const removeMemberContract = authedMembersOs.removeMember
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, memberId } = input;

		// Require admin/owner role
		await requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);

		// Get member from D1
		const member = await getMemberByIdForOrganization(db, {
			organizationId,
			memberId,
		});
		if (!member) {
			throw createError(ErrorCodes.NOT_FOUND, "Member not found");
		}

		// Cannot act on a member who outranks you; and cannot remove an owner
		// (transfer ownership first — preserves the last-owner invariant).
		assertCanManageTarget(context, member.role);
		if (member.role === "owner") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot remove organization owner. Transfer ownership first.",
			);
		}

		// Retain the local member until provider removal succeeds.
		const descopeTenantId = await getDescopeTenantId(db, organizationId);
		if (descopeTenantId && hasResolvedDescopeUserId(member.descopeUserId)) {
			const mgmt = getDescopeManagement(context.env, true);
			assertDescopeOk(
				await mgmt.management.user.removeTenant(
					member.descopeUserId,
					descopeTenantId,
				),
				"user.removeTenant",
			);
		}

		await removeMemberD1(db, memberId);

		return {
			success: true,
			message: `Member ${member.email} removed from organization`,
		};
	});

export const membersContractRouter = authedMembersOs.router({
	suspendAgentSeat: suspendAgentSeatContract,
	setMemberIdentity: setMemberIdentityContract,
	getMembershipReconciliation: getMembershipReconciliationContract,
	repairMembership: repairMembershipContract,
	listMembers: listMembersContract,
	getMember: getMemberContract,
	listRoles: listRolesContract,
	listPermissions: listPermissionsContract,
	listCapabilityScopes: listCapabilityScopesContract,
	inviteMember: inviteMemberContract,
	updateMemberRole: updateMemberRoleContract,
	setMemberPermissions: setMemberPermissionsContract,
	removeMember: removeMemberContract,
	acceptInvitation: acceptInvitationContract,
});

import { isAgentMemberKind } from "@tedix/api-contract/schemas/browser-agent-seat";
import {
	ASSIGNABLE_ROLES,
	PERMISSION_METADATA,
	ROLE_METADATA,
	ROLE_PERMISSION_GRANTS,
	TENANT_GRANTABLE_PERMISSIONS,
} from "@tedix/auth/rbac-definitions";
import {
	getMemberByIdForOrganization,
	listMemberRepresentatives,
	listTedisByMemberDescopeUserIds,
} from "@tedix/db/queries/member-reads";
import {
	countMembersByOrganization,
	getMembersByOrganization,
} from "@tedix/db/queries/member-memberships";
import {
	CAPABILITY_SCOPE_METADATA,
	CAPABILITY_SCOPES,
} from "@tedix/mcp-shared/auth/scopes";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { authedMembersOs, formatMemberResponse } from "./members-common";
import { requireOrganizationAccess } from "./members-guards";
import {
	acceptInvitationContract,
	inviteMemberContract,
} from "./members-invitations";
import {
	changeRemovalScheduleContract,
	getRemovalContract,
	listRemovalsContract,
	recordRemovalCheckContract,
	removalPreviewContract,
	removeMemberContract,
	setMemberPermissionsContract,
	updateMemberRoleContract,
} from "./members-management";
import {
	getMembershipReconciliationContract,
	repairMembershipContract,
} from "./members-reconciliation";
import {
	setMemberIdentityContract,
	suspendAgentSeatContract,
} from "./members-seats";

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
					!isAgentMemberKind(member.kind) && member.descopeUserId
						? [member.descopeUserId]
						: [],
				),
			)
		).flatMap((tedi) =>
			tedi.descopeUserId ? [[tedi.descopeUserId, tedi] as const] : [],
		),
	);
	return members.map((member) => {
		const tedi =
			!isAgentMemberKind(member.kind) && member.descopeUserId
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
		const { organizationId, limit, offset, status, role, search } = input;

		await requireOrganizationAccess(context, organizationId);

		// Get members from D1
		const members = await getMembersByOrganization(db, organizationId, {
			limit,
			offset,
			status,
			role,
			search,
		});

		const total = await countMembersByOrganization(db, organizationId, {
			status,
			role,
			search,
		});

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
	removalPreview: removalPreviewContract,
	changeRemovalSchedule: changeRemovalScheduleContract,
	listRemovals: listRemovalsContract,
	getRemoval: getRemovalContract,
	recordRemovalCheck: recordRemovalCheckContract,
	removeMember: removeMemberContract,
	acceptInvitation: acceptInvitationContract,
});

import { descopeProjectUserIdentity } from "@tedix/auth/external-identity";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";

// Role hierarchy for RBAC invariants. Higher rank = more authority.
const MEMBER_ROLE_RANK = { owner: 3, admin: 2, member: 1, viewer: 0 } as const;

export function memberRoleRank(role: string | null | undefined): number {
	return role && role in MEMBER_ROLE_RANK
		? MEMBER_ROLE_RANK[role as keyof typeof MEMBER_ROLE_RANK]
		: -1;
}

/**
 * The caller's effective role for member-management authority.
 *
 * A human's role is their `organization_members.role`. But a tenant's `org_admin`
 * OPERATOR tedi must also manage its own org's team without a human UI session
 * — it has no member row, so map it to an ADMIN-equivalent role.
 * Capped at admin on purpose: it can invite/manage admin/member/viewer but NOT
 * owner (the role-rank checks below still block owner, and the last-owner guard
 * still protects removals). Own-org is already enforced by
 * `requireOrganizationAccess` before any of these checks run, and a tedi's
 * `mcp:settings` scope is granted only by the `org_admin` capability profile.
 */
export function effectiveMemberRole(
	context: BaseContext,
): "owner" | "admin" | "member" | "viewer" | null {
	const userRole = context.userRole;
	if (userRole === "owner") return "owner";
	if (userRole === "admin") return "admin";
	if (userRole === "member") return "member";
	if (userRole === "viewer") return "viewer";
	if (context.tediId && context.tediScopes?.includes("mcp:settings.admin")) {
		return "admin";
	}
	return null;
}

/**
 * Accepting an invitation may only link the AUTHENTICATED caller's own Descope
 * account. `descopeUserId` arrives in the request body, and nothing used to
 * check it, so a caller could graft a third party's Descope account onto a
 * membership. A token with no user identity at all (M2M / tedi principal) has no
 * business accepting a human's invitation, so it fails closed.
 */
export function assertInvitationLinkTarget(
	context: BaseContext,
	requestedDescopeUserId: string,
) {
	const callerDescopeUserId = context.descopeUserId ?? context.user?.sub;
	if (!callerDescopeUserId || !context.user?.sub) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Accepting an invitation requires an authenticated user identity",
		);
	}
	if (
		requestedDescopeUserId !== callerDescopeUserId ||
		context.user.sub !== requestedDescopeUserId
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An invitation can only be linked to the authenticated user's own account",
		);
	}
	// Match normal sign-in. A project's configured API host can differ from
	// the issuer on the verified session, even for an existing account.
	return descopeProjectUserIdentity(context.user, {
		projectId: context.env.DESCOPE_PROJECT_ID,
		baseUrl: context.env.DESCOPE_BASE_URL,
	});
}

/**
 * An invitation may only be accepted by the person it was addressed to.
 *
 * Previously the handler checked only that the invitation existed and was still
 * pending, so any authenticated caller who knew a pending `memberId` could join
 * an organization they were never invited to. The id is no defence: the invite
 * email carries only a static `/login` URL (see inviteMember), so it is not a
 * bearer secret and is discoverable after login.
 *
 * Identity comes from the verified `email` claim; human Descope tokens carry it
 * (the Tedix OS session and the CMS M2M-vs-human split both depend on it) and a
 * token without one fails closed. Throws NOT_FOUND rather than FORBIDDEN so a
 * caller cannot probe which member ids correspond to live invitations.
 */
export function assertInvitationAddressedToCaller(
	context: BaseContext,
	invitationEmail: string,
): void {
	const callerEmail = context.user?.email;
	if (!callerEmail) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Accepting an invitation requires a verified email identity",
		);
	}
	if (
		invitationEmail.trim().toLowerCase() !== callerEmail.trim().toLowerCase()
	) {
		throw createError(ErrorCodes.NOT_FOUND, "Invitation not found");
	}
}

/**
 * Prevent vertical privilege escalation: a caller may not grant a role higher
 * than their own effective role (e.g. an admin — or an org_admin operator tedi —
 * inviting/promoting to owner).
 */
export function assertCanAssignRole(
	context: BaseContext,
	targetRole: string,
): void {
	if (
		memberRoleRank(targetRole) > memberRoleRank(effectiveMemberRole(context))
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Cannot assign the "${targetRole}" role: it outranks your own role.`,
		);
	}
}

/**
 * Prevent acting on a member who outranks the caller (e.g. an admin demoting or
 * removing an owner).
 */
export function assertCanManageTarget(
	context: BaseContext,
	targetCurrentRole: string | null | undefined,
): void {
	if (
		memberRoleRank(targetCurrentRole) >
		memberRoleRank(effectiveMemberRole(context))
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Cannot manage a member whose role outranks your own.",
		);
	}
}

/**
 * Verify the caller has admin-or-owner authority (a human admin/owner, or an
 * org_admin operator tedi in its own org).
 * Throws if insufficient permissions.
 */
export function requireAdminOrOwner(context: BaseContext): void {
	// A platform principal may administer memberships across organizations. The
	// target-org boundary is still enforced by requireOrganizationAccess(), which
	// only permits this bypass for an actual platform principal.
	if (isPlatformPrincipal(context)) return;
	const role = effectiveMemberRole(context);

	if (role !== "admin" && role !== "owner") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only admins and owners can manage organization members",
		);
	}
}

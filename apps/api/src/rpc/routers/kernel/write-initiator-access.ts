import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import { getExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principals";
import { roleImpliesPermission } from "@tedix/auth/rbac";
import type { BaseContext } from "../../orpc";

/**
 * Whether the human a parked Home write acts for may still act in the
 * organization: an active member whose current role or grants include the
 * permission that admitted them (`os:run` for the initiator of a Home turn,
 * `os:approve` for the approver of an agent-started run).
 */
export async function principalMayStillAct(
	context: BaseContext,
	organizationId: string,
	descopeUserId: string,
	permission: "os:run" | "os:approve",
): Promise<boolean> {
	const member = await getMemberByUserId(
		context.db,
		organizationId,
		descopeUserId,
	);
	if (member?.status !== "active") return false;
	if (roleImpliesPermission([member.role], permission)) return true;
	// Both permissions are tenant-grantable, so a member override counts.
	return (
		Array.isArray(member.customPermissions) &&
		member.customPermissions.includes(permission)
	);
}

/** Approval does not outlive the starting agent or its owning member's Home access. */
export async function initiatingAgentMayStillAct(
	context: BaseContext,
	organizationId: string,
	principalId: string,
): Promise<boolean> {
	const principal = await getExternalAgentPrincipal(context.db, {
		organizationId,
		principalId,
	});
	if (principal?.status !== "active") return false;
	return (
		principal.credentialBindingType !== "owner_user" ||
		principalMayStillAct(
			context,
			organizationId,
			principal.credentialBindingId,
			"os:run",
		)
	);
}

import { listOsWorkspaceOrganizationMemberRoles } from "@tedix/db/queries/os-collaborators/people";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsShareLinkRow } from "@tedix/db/schema/os-shares";
import { linkWorkspaceId } from "./os-share-guest-access";

/**
 * The one person who can answer a request for a private workspace: its owner.
 * A workspace open to the organization takes its access from people's roles,
 * so nobody is asked for it here.
 */
export function workspaceAccessDecider(
	workspace:
		| { visibility: string; ownerUserId: string | null; status: string }
		| null
		| undefined,
): string | null {
	return workspace?.visibility === "private" && workspace.status === "active"
		? workspace.ownerUserId
		: null;
}

/**
 * The one person who can invite someone to a link: the owner of the private
 * workspace its file is in, or else the admin who made the link. The rule of
 * `requireAudienceLink`, for one named person.
 */
export async function shareAccessDecider(
	db: DbQueryClient,
	link: OsShareLinkRow,
): Promise<string | null> {
	if (link.access !== "invited" || link.resourceType === "selection")
		return null;
	const { organizationId } = link;
	const workspaceId = await linkWorkspaceId(db, link);
	const workspace = workspaceId
		? await getOsWorkspace(db, { organizationId, workspaceId })
		: null;
	if (workspace?.visibility === "private")
		return workspaceAccessDecider(workspace);
	if (link.createdByKind !== "user") return null;
	const [creator] = await listOsWorkspaceOrganizationMemberRoles(db, {
		organizationId,
		userIds: [link.createdById],
	});
	return creator?.role === "owner" || creator?.role === "admin"
		? link.createdById
		: null;
}

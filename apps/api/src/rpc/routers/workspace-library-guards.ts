import { coreQueryDb } from "@tedix/db/core-store/scope";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { type OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { requireOrgId } from "../org-scope";
import { AUTHZ, userHoldsPermission } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import {
	assertOsWorkspaceVisible,
	resolveOsWorkspaceOwnerCandidate,
} from "../../services/os-workspace-visibility";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
export const readOs = authed.use(AUTHZ.osRead);
export const authorOs = authed.use(AUTHZ.osAuthor);
export const adminOs = authed.use(AUTHZ.osAdmin);

export function queryDb(context: BaseContext) {
	return coreQueryDb(context.env);
}

export function creator(context: BaseContext): {
	kind: OsCreatedByKind;
	id: string;
} {
	if (context.externalAgentPrincipalId) {
		return { kind: "external_agent", id: context.externalAgentPrincipalId };
	}
	if (context.tediId) return { kind: "tedi", id: context.tediId };
	if (context.authType === "user" && context.user?.sub) {
		return { kind: "user", id: context.user.sub };
	}
	if (context.authType === "apikey" && context.apiKey?.id) {
		return { kind: "service", id: context.apiKey.id };
	}
	if (context.serviceAccount?.clientId) {
		return { kind: "service", id: context.serviceAccount.clientId };
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		"No accountable principal for a Tedix OS workspace write",
	);
}

export function rethrowNameConflict(error: unknown): never {
	if (isUniqueConstraintError(error)) {
		throw createError(
			ErrorCodes.CONFLICT,
			"A workspace with this name already exists in the organization",
			error,
		);
	}
	throw error;
}

export async function requireWorkspace(
	context: BaseContext,
	workspaceId: string,
	options: Parameters<typeof assertOsWorkspaceVisible>[3] = {},
) {
	const organizationId = requireOrgId(context);
	const workspace = await getOsWorkspace(queryDb(context), {
		organizationId,
		workspaceId,
	});
	if (!workspace) {
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	}
	await assertOsWorkspaceVisible(
		context,
		workspace,
		"OS workspace not found",
		options,
	);
	return workspace;
}

/**
 * The member who will own a private workspace: the one human the caller acts
 * for. Machine principals cannot own one.
 */
export async function requirePrivateOwner(
	context: BaseContext,
): Promise<string> {
	const owner = await resolveOsWorkspaceOwnerCandidate(context);
	if (!owner) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A private workspace needs a member to own it; call as that member or their own tedi",
		);
	}
	return owner;
}

/**
 * Visibility patch for update. Making a workspace private hides it from every
 * other member, so only the member who created it may do that; sharing a
 * private workspace again is the owner's call (non-owners never reach here,
 * because requireWorkspace already hid it from them). With `ownerUserId` a
 * private workspace is given to another member (see `giveToMember`).
 */
export async function visibilityPatch(
	context: BaseContext,
	workspace: OsWorkspaceRow,
	visibility: OsWorkspaceRow["visibility"] | undefined,
	ownerUserId: string | undefined,
): Promise<Pick<OsWorkspaceRow, "visibility" | "ownerUserId"> | null> {
	if (ownerUserId !== undefined) {
		if ((visibility ?? workspace.visibility) !== "private") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a private workspace has an owner; send visibility private",
			);
		}
		return giveToMember(context, workspace, ownerUserId);
	}
	if (!visibility || visibility === workspace.visibility) return null;
	if (visibility === "org") return { visibility, ownerUserId: null };
	const owner = await requirePrivateOwner(context);
	if (workspace.createdByKind !== "user" || workspace.createdById !== owner) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the member who created this workspace can make it private",
		);
	}
	return { visibility, ownerUserId: owner };
}

/**
 * Give a workspace to one member as a private workspace. A signed-in person
 * may do it when they own it now (its private owner, or the member who
 * created an org workspace), or when they administer the organization and
 * give an org workspace to someone else. The new owner must be an active
 * member. Afterwards only the new owner sees it, the giver included.
 */
async function giveToMember(
	context: BaseContext,
	workspace: OsWorkspaceRow,
	ownerUserId: string,
): Promise<Pick<OsWorkspaceRow, "visibility" | "ownerUserId">> {
	const caller =
		context.authType === "user" && !context.tediId ? context.user?.sub : null;
	const ownsIt =
		Boolean(caller) &&
		(workspace.visibility === "private"
			? workspace.ownerUserId === caller
			: workspace.createdByKind === "user" && workspace.createdById === caller);
	const adminForMember =
		workspace.visibility === "org" &&
		ownerUserId !== caller &&
		userHoldsPermission(context, "settings:manage");
	if (!caller || !(ownsIt || adminForMember)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the workspace's owner, or an organization admin giving it to a member, can choose its owner",
		);
	}
	const member = await getMemberByUserId(
		context.db,
		requireOrgId(context),
		ownerUserId,
	);
	if (member?.status !== "active") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The new owner must be an active member of this organization",
		);
	}
	return { visibility: "private", ownerUserId };
}

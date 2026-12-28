import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { getOsWorkspaceResourceCopy } from "@tedix/db/queries/os-workspaces/resources";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { getRequestOrganizationMembership } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { isPersonWithCurrentRole } from "../orpc-authorization";
import { requireWorkspace } from "./workspace-guards";

export async function requireMember(context: BaseContext) {
	const organizationId = requireOrgId(context);
	let subject = context.authType === "user" ? context.user?.sub : undefined;
	// A trusted Home call may act only for its own member, never a supplied user id.
	if (
		context.authType === "service-binding" &&
		context.tediId &&
		context.descopeUserId
	) {
		const tedi = await getTediByIdForOrganization(
			context.db,
			context.tediId,
			organizationId,
		);
		if (tedi?.status === "active" && tedi.ownerUserId === context.descopeUserId)
			subject = context.descopeUserId;
	}
	const member = subject
		? await getRequestOrganizationMembership(context, organizationId, subject)
		: undefined;
	if (!member || member.status !== "active")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An active member identity is required for workspace skill drafts",
		);
	return member;
}

export async function requireLinkedSkill(
	context: BaseContext,
	target: { workspaceId: string; resourceId: string },
) {
	const workspace = await requireWorkspace(context, target.workspaceId);
	if (workspace.status !== "active")
		throw createError(ErrorCodes.FORBIDDEN, "Workspace is not active");
	const resource = await getOsWorkspaceResourceCopy(context.db, {
		organizationId: workspace.organizationId,
		...target,
	});
	if (
		!resource ||
		resource.status !== "active" ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "skill" ||
		resource.connectionScope !== "tenant"
	) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Active workspace skill resource not found",
		);
	}
	const skill = await getSkillEntry(
		context.db,
		resource.providerResourceId,
		workspace.organizationId,
	);
	if (!skill || skill.lifecycleState === "archived")
		throw createError(ErrorCodes.NOT_FOUND, "Linked skill not found");
	return { workspace, resource, skill };
}

export function canReviewDrafts(
	context: BaseContext,
	actor: Awaited<ReturnType<typeof requireMember>>,
) {
	return (
		isPersonWithCurrentRole(context) &&
		actor.kind === "human" &&
		["owner", "admin"].includes(actor.role)
	);
}

export function assertHumanDraftAdministrator(
	context: BaseContext,
	actor: Awaited<ReturnType<typeof requireMember>>,
) {
	if (!canReviewDrafts(context, actor))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Sign in to Tedix OS as an active owner or administrator to manage workspace skill draft access",
		);
}

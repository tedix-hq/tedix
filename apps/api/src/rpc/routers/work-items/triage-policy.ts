import { WorkTriageGrantSchema } from "@tedix/api-contract/schemas/work-specification-policy";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import type { Project } from "@tedix/db/schema/projects";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { verifiedActiveWorkActor } from "../work-items-principal";
import { verifiedActiveUserMembership } from "../work-items-user-membership";

export function workTriageGrant(
	project: Project | null | undefined,
	tediId: string,
) {
	if (project?.status !== "active" || project.leadTediId !== tediId) return;
	const grant = WorkTriageGrantSchema.safeParse(project.metadata?.workTriage);
	if (grant.success && grant.data.tediId === tediId) return grant.data;
}

export async function requireProposalTriageOwner(
	context: BaseContext,
	orgId: string,
) {
	if (
		context.ownerHostSessionId ||
		context.browserAgentSeat ||
		context.externalAgentPrincipalId ||
		context.tediId ||
		(await verifiedActiveWorkActor(context, orgId)).type !== "user"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work proposal policy requires a human organization owner",
		);
	const member = await verifiedActiveUserMembership(context, orgId);
	if (member.role !== "owner")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work proposal policy requires a human organization owner",
		);
	return { type: "user" as const, id: member.userId };
}

export async function assertWorkTriageGrant(
	context: BaseContext,
	orgId: string,
	existing: unknown,
	incoming: unknown,
) {
	if (
		incoming === undefined ||
		JSON.stringify(incoming) === JSON.stringify(existing)
	)
		return;
	const actor = await verifiedActiveWorkActor(context, orgId);
	if (
		actor.type !== "user" ||
		(await verifiedActiveUserMembership(context, orgId)).role !== "owner"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work triage delegation requires a human organization owner",
		);
	if (incoming !== null && !WorkTriageGrantSchema.safeParse(incoming).success)
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid Work triage grant");
}

/**
 * Keep automatic triage on routine proposals and preserve existing custody.
 * With `projectOwnerCustody`, a proposal owned by the project's human owner
 * (who can grant triage) stays theirs; the tedi is only the accepting actor.
 */
export async function workTriageAuthority(
	context: BaseContext,
	item: WorkItem,
	projectId: string,
	options: { projectOwnerCustody?: boolean } = {},
) {
	if (
		!context.tediId ||
		item.disposition !== "proposed" ||
		(item.projectId !== null && item.projectId !== projectId) ||
		item.parentWorkItemId ||
		!["low", "medium"].includes(item.riskLevel) ||
		![
			"coding",
			"research",
			"document",
			"design",
			"operations",
			"incident",
		].includes(item.workKind) ||
		item.requiredAuthorities.length ||
		item.requiredCapabilities.length ||
		(item.stewardId &&
			(item.stewardType !== "tedi" || item.stewardId !== context.tediId)) ||
		item.reviewerId
	)
		return;
	const actor = await verifiedActiveWorkActor(context, item.orgId);
	if (actor.type !== "tedi") return;
	const project = await getProjectByIdForOrganization(
		context.db,
		item.orgId,
		projectId,
	);
	if (
		item.accountableOwnerId &&
		!(
			(item.accountableOwnerType === "tedi" &&
				item.accountableOwnerId === context.tediId) ||
			(options.projectOwnerCustody &&
				item.accountableOwnerType === "user" &&
				project?.ownerUserId &&
				item.accountableOwnerId === project.ownerUserId)
		)
	)
		return;
	const grant = workTriageGrant(project, actor.id);
	if (grant) return { actor, grant };
}

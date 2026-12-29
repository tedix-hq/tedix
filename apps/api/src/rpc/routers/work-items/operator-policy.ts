import {
	awaitsHumanTaskOperator,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-item-detail";
import { WorkOperatorsSchema } from "@tedix/api-contract/schemas/work-specification-policy";
import { ProjectReviewRuleSchema } from "@tedix/api-contract/schemas/work-attention";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { awaitsEscalatedReviewDecision } from "@tedix/db/queries/work-items/hand-in";
import type { Project } from "@tedix/db/schema/projects";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { requireOrgId } from "../../org-scope";
import { verifiedActiveWorkActor } from "../work-items-principal";
import { verifiedActiveUserMembership } from "../work-items-user-membership";

const OPERATOR_ACTION_WORDS = {
	acceptance: "accept tasks",
	completion: "complete tasks",
	cancellation: "decline or cancel tasks",
};

export async function workItemOperatorAuthor(
	context: BaseContext,
	item: WorkItem,
	action: "acceptance" | "completion" | "cancellation",
	readProject?: Project | null,
): Promise<string> {
	if (item.orgId !== requireOrgId(context))
		throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
	const membership = await verifiedActiveUserMembership(context, item.orgId);
	if (membership.role === "owner" || membership.role === "admin")
		return membership.userId;
	const project =
		membership.role === "member" && item.projectId
			? readProject === undefined
				? await getProjectByIdForOrganization(
						context.db,
						item.orgId,
						item.projectId,
					)
				: readProject
			: undefined;
	const grant = WorkOperatorsSchema.safeParse(project?.metadata?.workOperators);
	if (
		project?.status === "active" &&
		project.id === item.projectId &&
		project.orgId === item.orgId &&
		grant.success &&
		grant.data.userIds.includes(membership.userId) &&
		grant.data.actions.includes(action)
	)
		return membership.userId;
	throw createError(
		ErrorCodes.FORBIDDEN,
		`Your role in this organization does not allow this. Ask an owner or admin, or someone this task's project lets ${OPERATOR_ACTION_WORDS[action]}.`,
	);
}

/** Advisory: the signed-in accountable owner may close or recheck after an escalated Check fails. */
export async function canShowEscalatedReviewDecision(
	context: BaseContext,
	item: WorkItem,
): Promise<boolean> {
	if (
		context.authType !== "user" ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.externalAgentClientRecordId ||
		item.accountableOwnerType !== "user" ||
		!awaitsEscalatedReviewDecision(item)
	)
		return false;
	try {
		const actor = await verifiedActiveWorkActor(context, item.orgId);
		return actor.type === "user" && actor.id === item.accountableOwnerId;
	} catch {
		return false;
	}
}

/** Advisory: a signed-in owner or admin may request a Check of completed Work. */
export async function canShowHistoricalCheckRequest(
	context: BaseContext,
	item: WorkItem,
): Promise<boolean> {
	if (
		item.disposition !== "completed" ||
		item.reviewOfWorkItemId ||
		context.authType !== "user" ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.externalAgentClientRecordId
	)
		return false;
	try {
		const membership = await verifiedActiveUserMembership(context, item.orgId);
		return membership.role === "owner" || membership.role === "admin";
	} catch {
		return false;
	}
}

/** Advisory permission for the signed-in person's Work detail page. */
export async function canShowWorkItemCompletion(
	context: BaseContext,
	item: WorkItem,
	project: Project | null,
): Promise<boolean> {
	if (
		item.disposition !== "accepted" ||
		context.authType !== "user" ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.externalAgentClientRecordId
	)
		return false;
	try {
		if (workCompletionNeedsCheckNote(item)) {
			const membership = await verifiedActiveUserMembership(
				context,
				item.orgId,
			);
			return membership.role === "owner" || membership.role === "admin";
		}
		if (item.reviewOfWorkItemId) return false;
		if (item.handedInAt && !awaitsHumanTaskOperator(item)) {
			if (item.reviewPolicy !== "approval") return false;
			const membership = await verifiedActiveUserMembership(
				context,
				item.orgId,
			);
			return membership.userId === item.reviewerId;
		}
		if (item.reviewPolicy === "approval" && item.metadata?.handInFeedback)
			return false;
		await workItemOperatorAuthor(context, item, "completion", project);
		return true;
	} catch {
		return false;
	}
}

export async function assertWorkOperatorGrant(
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
	if (actor.type !== "user")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work operator delegation requires a human organization owner",
		);
	const membership = await verifiedActiveUserMembership(context, orgId);
	if (membership.role !== "owner")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work operator delegation requires an active organization owner",
		);
	if (incoming !== null && !WorkOperatorsSchema.safeParse(incoming).success)
		throw createError(ErrorCodes.BAD_REQUEST, "Invalid Work operator grant");
}

/**
 * Anyone who may edit the project can make an area always need a check;
 * only a person can turn that rule off, as with lowering a review level.
 */
export async function assertProjectReviewRuleChange(
	context: BaseContext,
	orgId: string,
	existing: unknown,
	incoming: unknown,
) {
	if (incoming === undefined) return;
	const before = ProjectReviewRuleSchema.safeParse(existing).data;
	const after = ProjectReviewRuleSchema.safeParse(incoming).data;
	const risks = (rule: typeof before) =>
		rule?.reviewRisks ?? defaultRunnerChecks.reviewRisks;
	const lowered =
		(before?.alwaysCheck === true && after?.alwaysCheck !== true) ||
		risks(before).some((risk) => !risks(after).includes(risk)) ||
		(after?.verification === "off" && before?.verification !== "off");
	if (!lowered) return;
	const actor = await verifiedActiveWorkActor(context, orgId);
	if (actor.type !== "user")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a person can lower an area's checks or turn off its production verification",
		);
}

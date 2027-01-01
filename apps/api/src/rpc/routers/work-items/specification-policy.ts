import { humanHandInAssignee } from "@tedix/api-contract/schemas/work-item-detail";
import {
	memberEditableWorkFields,
	WorkSpecificationContributorsSchema,
} from "@tedix/api-contract/schemas/work-specification-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { tediRepeat } from "@tedix/api-contract/utils/task-repeat";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { isWorkItemCreator } from "@tedix/db/queries/work-items/specification-access";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { requireOrgId } from "../../org-scope";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import { workItemStewardActor } from "./steward-policy";

export async function workItemSpecificationActor(
	context: BaseContext,
	item: WorkItem,
	input: Record<string, unknown>,
) {
	if (
		context.authType !== "user" ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.externalAgentClientRecordId
	)
		return workItemStewardActor(context, item, "specification");
	if (item.orgId !== requireOrgId(context))
		throw createError(ErrorCodes.FORBIDDEN, "Access denied to this Work Item");
	const membership = await verifiedActiveUserMembership(context, item.orgId);
	const actor = { type: "user" as const, id: membership.userId };
	if (membership.role === "owner" || membership.role === "admin") return actor;
	if (membership.role !== "member")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Specification edits require a member role",
		);
	// The runs of a tedi's repeating task start for the person who set it.
	if (
		setsTediRepeat(item, actor) &&
		onlyRepeats(input.planning ?? {}) &&
		Object.entries(input).every(
			([key, value]) => value === undefined || repeatFields.has(key),
		)
	)
		return actor;
	const allowed = new Set([
		"id",
		"expectedWorkItemVersion",
		...memberEditableWorkFields,
		"workspaceId",
		// The person who does a task plans when. Nothing else follows from it.
		...(humanHandInAssignee(item) === actor.id ? ["dueDate", "startAt"] : []),
	]);
	if (
		onlyRepeats(input.planning) &&
		(await repeatsOwnTask(context, item, actor))
	)
		allowed.add("planning");
	if (
		Object.entries(input).some(
			([key, value]) => value !== undefined && !allowed.has(key),
		)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Members may edit the title, description, priority and workspace, the due and start date of a task they do themselves, and how a task they made for themselves repeats; an owner or admin can change the rest",
		);
	if (await mayEditAsMember(context.db, item, actor.id)) return actor;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"Only the person who proposed this task, its owner, or an organization owner or admin can edit it.",
	);
}

const repeatFields = new Set([
	"id",
	"expectedWorkItemVersion",
	"planning",
	"dueDate",
	"startAt",
]);

const onlyRepeats = (planning: unknown) =>
	isRecord(planning) &&
	Object.entries(planning).every(
		([key, value]) =>
			key === "repeats" || key === "repeatsPaused" || value === undefined,
	);

/** Whether this person set how a tedi repeats the task. */
export function setsTediRepeat(item: WorkItem, actor: { id: string }): boolean {
	return !!tediRepeat(item) && item.metadata?.repeatsSetBy === actor.id;
}

/**
 * Whether this person decides how the task repeats: they made it for
 * themselves, or they set a tedi to repeat it. Later copies are filed by the
 * system, so those belong to the person who made the task repeat.
 */
export async function repeatsOwnTask(
	context: BaseContext,
	item: WorkItem,
	actor: { id: string },
): Promise<boolean> {
	if (setsTediRepeat(item, actor)) return true;
	return (
		humanHandInAssignee(item) === actor.id &&
		(item.metadata?.repeatsSetBy === actor.id ||
			(await isWorkItemCreator(context.db, {
				orgId: item.orgId,
				workItemId: item.id,
				userId: actor.id,
			})))
	);
}

export async function assertSpecificationContributorGrant(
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
	const membership = await verifiedActiveUserMembership(
		context,
		orgId,
		"owner/admin",
	);
	if (membership.role !== "owner" && membership.role !== "admin")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Project contributor grants require an active owner/admin",
		);
	if (
		incoming !== null &&
		!WorkSpecificationContributorsSchema.safeParse(incoming).success
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Invalid specification contributor grant",
		);
}

async function mayEditAsMember(
	db: Parameters<typeof isWorkItemCreator>[0],
	item: WorkItem,
	userId: string,
): Promise<boolean> {
	if (
		item.accountableOwnerType === "user" &&
		item.accountableOwnerId === userId
	)
		return true;
	if (
		await isWorkItemCreator(db, {
			orgId: item.orgId,
			workItemId: item.id,
			userId: userId,
		})
	)
		return true;
	const project = item.projectId
		? await getProjectByIdForOrganization(db, item.orgId, item.projectId)
		: undefined;
	const grant = WorkSpecificationContributorsSchema.safeParse(
		project?.metadata?.workSpecificationContributors,
	);
	return (
		grant.success &&
		project?.status === "active" &&
		grant.data.userIds.includes(userId)
	);
}

/** Whether the signed-in person is offered the edit form at all. */
export async function canShowSpecificationEditor(
	db: Parameters<typeof isWorkItemCreator>[0],
	item: WorkItem,
	membership: { role: string; userId: string } | null,
): Promise<boolean> {
	if (!membership) return false;
	if (membership.role === "owner" || membership.role === "admin") return true;
	return (
		membership.role === "member" &&
		(await mayEditAsMember(db, item, membership.userId))
	);
}

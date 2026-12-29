import {
	canHandInForHumanReview,
	humanHandInAssignee,
} from "@tedix/api-contract/schemas/work-item-detail";
import {
	canOperateProjectWork,
	WorkOperatorsSchema,
} from "@tedix/api-contract/schemas/work-specification-policy";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import { and, eq, inArray, isNull, notExists, or, sql } from "drizzle-orm";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { anyIds, jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema-pg/tables/access";
import { workAttempts, workItems } from "../../schema-pg/tables/work";
import type { WorkItem } from "../../schema/work-items";
import { getProjectByIdForOrganization } from "../projects/crud";
import { getMemberAccessByUserId } from "../member-reads";
import {
	ACTIVE_ATTEMPT_STATES,
	getScopedWorkItem,
	WorkFactoryError,
} from "./factory-state";
import { reviewEvent } from "./review-event";

export async function handInHumanTask(
	db: DbQueryClient,
	item: WorkItem,
	userId: string,
	expectedVersion: number,
	note?: string,
) {
	if (item.version !== expectedVersion || humanHandInAssignee(item) !== userId)
		throw new WorkFactoryError(
			"NOT_READY",
			"This task is no longer ready for your hand-in.",
		);
	if (note && containsCardSecret(note))
		throw new WorkFactoryError("ACCEPTANCE_REQUIRED", CARD_SECRET_MESSAGE);
	return saveHandIn(db, item, userId, { note });
}

export async function checkChatTaskHandIn(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
) {
	if (
		(item.executorType && item.executorType !== "human") ||
		item.reviewWorkItemId ||
		!canHandInForHumanReview(item) ||
		!item.projectId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This task needs its assigned run or review.",
		);
	const [member, project] = await Promise.all([
		getMemberAccessByUserId(db, item.orgId, actorId),
		getProjectByIdForOrganization(db, item.orgId, item.projectId),
	]);
	const assignee = humanHandInAssignee({ ...item, executorType: "human" });
	if (
		member?.status !== "active" ||
		member.kind !== "human" ||
		!member.userId ||
		!project ||
		project.status !== "active" ||
		(assignee !== member.userId &&
			!canOperateProjectWork(member, project, "completion"))
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This task cannot be handed in from this chat.",
		);
	return member.userId;
}

export async function handInChatTask(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	outputId: string,
) {
	const userId = await checkChatTaskHandIn(db, item, actorId);
	return saveHandIn(db, item, userId, { outputId });
}

async function saveHandIn(
	db: DbQueryClient,
	item: WorkItem,
	userId: string,
	{ note, outputId }: { note?: string; outputId?: string },
) {
	const project = item.projectId
		? await getProjectByIdForOrganization(db, item.orgId, item.projectId)
		: null;
	const grant = WorkOperatorsSchema.safeParse(project?.metadata?.workOperators);
	const operators =
		project?.status === "active" &&
		grant.success &&
		grant.data.actions.includes("completion")
			? grant.data.userIds
			: [];
	const members = organizationMembers;
	const recipients = await db
		.select({ id: members.userId, name: members.name, role: members.role })
		.from(members)
		.where(
			and(
				eq(members.organizationId, item.orgId),
				eq(members.kind, "human"),
				eq(members.status, "active"),
				item.reviewPolicy === "approval"
					? eq(members.userId, item.reviewerId!)
					: or(
							inArray(members.role, ["owner", "admin"]),
							and(
								eq(members.role, "member"),
								anyIds(members.userId, operators),
							),
						),
			),
		);
	if (!recipients.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"There is no active reviewer for this task.",
		);
	const at = new Date().toISOString();
	const receipt = crypto.randomUUID();
	const [updated] = await db.batch([
		db
			.update(workItems)
			.set({
				handedInAt: at,
				dispatchState: "held",
				version: item.version + 1,
				updatedAt: at,
				metadata: {
					...item.metadata,
					humanHandInBy: userId,
					humanHandInReceipt: receipt,
					humanHandInRecipients: recipients.map((row) => row.id),
					humanHandInReviewerNames: recipients.map(
						(row) =>
							row.name?.trim() ||
							(item.reviewPolicy === "approval"
								? "the assigned approver"
								: row.role === "member"
									? "a project member allowed to complete tasks"
									: `an organization ${row.role}`),
					),
					humanHandInNote: note ?? null,
					...(outputId ? { chatTaskResultOutputId: outputId } : {}),
				},
			})
			.where(
				and(
					eq(workItems.id, item.id),
					eq(workItems.orgId, item.orgId),
					eq(workItems.version, item.version),
					eq(workItems.disposition, "accepted"),
					isNull(workItems.handedInAt),
					notExists(
						db
							.select({ one: sql`1` })
							.from(workAttempts)
							.where(
								and(
									eq(workAttempts.orgId, item.orgId),
									eq(workAttempts.workItemId, item.id),
									inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
								),
							),
					),
				),
			)
			.returning({ id: workItems.id }),
		reviewEvent(db, {
			item,
			at,
			actorId: userId,
			event: "work.handed_in",
			payload: { note: note ?? null, ...(outputId ? { outputId } : {}) },
			after: sql`${jsonRead(workItems.metadata, ["humanHandInReceipt"])} = ${receipt}`,
		}),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Task changed or has a run in progress.",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

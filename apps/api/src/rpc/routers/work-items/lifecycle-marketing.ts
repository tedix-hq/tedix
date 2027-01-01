import { commentTaskFiles } from "@tedix/api-contract/schemas/task-files";
import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { SHARED_QUESTION_DECISION_PREFIX } from "@tedix/api-contract/utils/work-interaction-text";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import {
	addWorkItemComment,
	addWorkItemCommentIfAbsent,
	deleteWorkItemComment,
	editWorkItemComment,
	getWorkItemCommentById,
} from "@tedix/db/queries/work-items/comments";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import { mentionedExecutor } from "../../../services/lane-dispatch-plan";
import { ErrorCodes, createError } from "../../orpc";
import { verifiedWorkItemCommentAuthor } from "../work-items-principal";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import {
	keyedCommentId,
	mentionedTedisIn,
	recordCommentObservation,
	shareOwnerReport,
	wakeMentionedTedi,
} from "./comment-helpers";
import { workItemStewardActor } from "./steward-policy";
import { deleteCommentTaskFiles, requireTaskFiles } from "./task-files";
import { authOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";

export const addCommentProcedure = authOs.addComment.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const questionKey = input.idempotencyKey?.startsWith(
			SHARED_QUESTION_DECISION_PREFIX,
		)
			? input.idempotencyKey.slice(SHARED_QUESTION_DECISION_PREFIX.length)
			: undefined;
		if (questionKey !== undefined) {
			const question = await getWorkInteraction(context.db, {
				orgId: workItem.orgId,
				interactionId: questionKey,
			});
			const author = await verifiedWorkItemCommentAuthor(
				context,
				workItem.orgId,
				input.metadata,
			);
			if (
				question?.workItemId !== workItem.id ||
				question.metadata.questionGroupId !== questionKey ||
				question.creatorType !== author.authorType ||
				question.creatorId !== author.authorId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the sender can record the choice for this shared question.",
				);
		}
		const commentId = input.idempotencyKey
			? await keyedCommentId(workItem.orgId, workItem.id, input.idempotencyKey)
			: crypto.randomUUID();
		if (input.idempotencyKey) {
			const existing = await getWorkItemCommentById(context.db, commentId);
			if (existing) return existing;
		}
		const taskFiles = await requireTaskFiles(
			context,
			workItem,
			input.fileIds ?? [],
		);
		try {
			const author = await verifiedWorkItemCommentAuthor(
				context,
				workItem.orgId,
				input.metadata,
			);
			if (
				input.requestDelegation === true &&
				!workItem.executorId &&
				/\bdelegat(?:ed|ion)\b/i.test(input.body)
			) {
				const assignment =
					mentionedExecutor(input.body, []) ??
					mentionedExecutor(
						input.body,
						await getTedisByOrganization(context.db, workItem.orgId),
					);
				if (assignment) {
					const actor = await workItemStewardActor(
						context,
						workItem,
						"specification",
					);
					if (
						assignment.tediId &&
						assignment.tediId !== workItem.accountableOwnerId
					)
						await requireOwnerAdminWorkItemAuthor(
							context,
							workItem.orgId,
							"Tedi accountability assignment",
						);
					await updateWorkItemSpecification(context.db, {
						orgId: workItem.orgId,
						workItemId: workItem.id,
						actor,
						expectedWorkItemVersion: workItem.version,
						...(assignment.tediId
							? {
									executorReference: {
										type: "tedi" as const,
										id: assignment.tediId,
									},
								}
							: {
									executorReference: workExecutorReference(assignment.executor),
								}),
						...(assignment.tediId
							? {
									accountableOwnerType: "tedi" as const,
									accountableOwnerId: assignment.tediId,
								}
							: {}),
					});
				}
			}
			const observation = input.observation
				? await recordCommentObservation(context, workItem, {
						...input.observation,
						body: input.body,
					})
				: undefined;
			// A person's @ names the tedis they address; only people wake a tedi so
			// two tedis cannot keep answering each other.
			const mentionedTedis =
				author.authorType === "user" && input.body.includes("@")
					? await mentionedTedisIn(
							context,
							workItem.orgId,
							input.body,
							input.pickedMentions,
						)
					: [];
			const selectedPeople =
				author.authorType === "user"
					? [
							...new Set(
								input.pickedMentions?.flatMap(({ userId }) =>
									userId ? [userId] : [],
								),
							),
						]
					: [];
			const members = await getMembersByAnyUserId(
				context.db,
				workItem.orgId,
				selectedPeople,
			);
			const mentionedUserIds = [
				...new Set(
					[...members.values()].flatMap((member) =>
						member.status === "active" &&
						member.kind === "human" &&
						member.userId &&
						member.userId !== author.authorId
							? [member.userId]
							: [],
					),
				),
			];
			const metadata = { ...author.metadata };
			delete metadata.mentionedTediIds;
			delete metadata.taskFiles;
			const params = {
				id: commentId,
				workItemId: input.id,
				orgId: workItem.orgId,
				authorType: author.authorType,
				authorId: author.authorId,
				recordActivity: true,
				mentionedUserIds,
				opensOwnerUpdate: input.requestOwnerUpdate === true,
				body: input.body,
				metadata: toJsonRecord({
					...metadata,
					...(observation ? { observationId: observation.id } : {}),
					...(mentionedTedis.length
						? { mentionedTediIds: mentionedTedis.map((tedi) => tedi.id) }
						: {}),
					...(taskFiles.length ? { taskFiles } : {}),
				}),
				createdAt: new Date().toISOString(),
			};
			const { comment, inserted } = input.idempotencyKey
				? await addWorkItemCommentIfAbsent(context.db, params)
				: {
						comment: await addWorkItemComment(context.db, params),
						inserted: true,
					};
			if (inserted)
				for (const tedi of mentionedTedis)
					wakeMentionedTedi(context, workItem, comment, tedi);
			if (inserted && author.authorType === "user" && author.authorId)
				await shareOwnerReport(context, workItem, comment);

			return comment;
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const editCommentProcedure = authOs.editComment.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const author = await verifiedWorkItemCommentAuthor(
			context,
			workItem.orgId,
			undefined,
		);
		if (!author.authorId)
			throw createError(ErrorCodes.FORBIDDEN, "Comment author is unknown");
		const comment = await editWorkItemComment(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			commentId: input.commentId,
			authorType: author.authorType,
			authorId: author.authorId,
			body: input.body,
			editedAt: new Date().toISOString(),
		});
		if (!comment)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Comment not found, or it is not yours to edit",
			);
		return comment;
	},
);

export const deleteCommentProcedure = authOs.deleteComment.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const author = await verifiedWorkItemCommentAuthor(
			context,
			workItem.orgId,
			undefined,
		);
		if (!author.authorId)
			throw createError(ErrorCodes.FORBIDDEN, "Comment author is unknown");
		const comment = await getWorkItemCommentById(context.db, input.commentId, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
		});
		const deleted = await deleteWorkItemComment(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			commentId: input.commentId,
			authorType: author.authorType,
			authorId: author.authorId,
		});
		if (!deleted)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Comment not found, or it is not yours to delete",
			);
		await deleteCommentTaskFiles(
			context,
			workItem,
			commentTaskFiles(comment?.metadata),
		);
		return { deleted: true as const };
	},
);

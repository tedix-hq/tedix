import { verifiedWorkItemCommentAuthor } from "../work-items-principal";
import { humanHandInAssignee } from "@tedix/api-contract/schemas/work-item-detail";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import {
	assertNativeStewardCloseout,
	normalizeNativeStewardCloseoutInput,
} from "./native-steward-closeout-validation";
import { WorkCaseSchema } from "@tedix/api-contract/schemas/work-cases";
import { WORK_ITEM_COMMENT_PAGE_SIZE } from "@tedix/api-contract/schemas/work-item-comments";
import { type WorkItemRelationEdge } from "@tedix/api-contract/schemas/work-item-graph";
import { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { withAuthorization } from "../../orpc-authorization";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects/crud";
import { listWorkCasesForWorkItem } from "@tedix/db/queries/work-items/case-items";
import {
	getWorkItemCommentById,
	listWorkItemChecklistStates,
	listWorkItemCommentPage,
} from "@tedix/db/queries/work-items/comments";
import { listTaskFiles } from "@tedix/db/queries/work-item-sources/reads";
import { listWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import { latestStartReceipts } from "@tedix/db/queries/work-items/repeating-tasks";
import { listWorkItemRelations } from "@tedix/db/queries/work-items/relations";
import { resolveWorkEvidenceRow } from "../../../services/work-evidence-read";
import {
	canShowEscalatedReviewDecision,
	canShowHistoricalCheckRequest,
	canShowWorkItemCompletion,
} from "./operator-policy";
import { canWithdrawOwnProposal } from "./proposal-withdrawal";
import {
	repeatsOwnTask,
	setsTediRepeat,
	canShowSpecificationEditor,
} from "./specification-policy";
import { assertWorkItemAccess, resolveWorkItemId } from "./access-guards";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { authOs } from "./work-authorization";
import { workItemReadOutput } from "./work-item-read-output";
import { canShowRepeat, readRepeatRuns } from "./repeating-task";

export function workRelationEdge({
	id,
	fromWorkItemId,
	toWorkItemId,
	relationType,
	createdAt,
}: WorkItemRelationEdge) {
	return { id, fromWorkItemId, toWorkItemId, relationType, createdAt };
}

export const getByIdProcedure = authOs.getById.handler(
	async ({ input, context }) => {
		const request =
			input.nativeStewardCloseout !== undefined
				? normalizeNativeStewardCloseoutInput({
						nativeStewardCloseout: input.nativeStewardCloseout,
					})
				: { id: input.id, nativeStewardCloseout: undefined };
		if (request.nativeStewardCloseout)
			await assertNativeStewardCloseout(context, {
				id: request.id,
				nativeStewardCloseout: request.nativeStewardCloseout,
			});
		const id = await resolveWorkItemId(context, request.id);
		// Both reads are scoped to the caller's organization, so they need not wait
		// for the item. A failure leaves its field empty; the item still shows.
		const runState =
			"includeRunState" in input && input.includeRunState && !input.view
				? Promise.allSettled([
						import("./work-item-attempts").then(({ readAttemptCliPage }) =>
							readAttemptCliPage(context.db, {
								orgId: requireOrgId(context),
								workItemId: id,
								limit: 1,
							}),
						),
						// This route skips output validation, and the gateway refuses
						// fields the published schema does not name.
						import("./work-item-readiness").then(
							async ({ readCallerReadiness }) =>
								WorkItemReadinessSchema.parse(
									await readCallerReadiness(context, {
										orgId: requireOrgId(context),
										id,
									}),
								),
						),
					])
				: undefined;
		const workItem = await assertWorkItemAccess(context, id);
		const commentScope = { orgId: workItem.orgId, workItemId: id };
		const commentPageInput = {
			...commentScope,
			limit: WORK_ITEM_COMMENT_PAGE_SIZE,
			withTotal: true,
		};
		const files = () =>
			listTaskFiles(
				context.db,
				commentScope,
				"taskFileOffset" in input ? input.taskFileOffset : undefined,
			);
		if ("view" in input && input.view) {
			const [taskFiles, comments] = await Promise.all([
				files(),
				input.view === "comments"
					? listWorkItemCommentPage(context.db, commentPageInput)
					: { comments: [], commentCount: null, commentsNextCursor: null },
			]);
			return {
				workItem: workItemReadOutput(workItem),
				...taskFiles,
				...comments,
				project: null,
				epics: [],
				evidence: [],
				evidenceNextCursor: null,
			};
		}
		const checklistKeys =
			workItem.description
				?.split(/\r?\n/)
				.flatMap((line, index) =>
					/\[[ xX]\]/.test(line) ? [`${index}:${line}`] : [],
				) ?? [];
		const [
			commentPage,
			checklistStates,
			evidencePage,
			project,
			epics,
			relationPage,
			tediStartComment,
			repeats,
			taskFiles,
		] = await Promise.all([
			listWorkItemCommentPage(context.db, commentPageInput),
			checklistKeys.length
				? listWorkItemChecklistStates(context.db, {
						...commentScope,
						keys: checklistKeys,
					})
				: [],
			listWorkItemEvidence(context.db, {
				orgId: workItem.orgId,
				workItemId: id,
				limit: 100,
			}),
			workItem.projectId
				? getProjectByIdForOrganization(
						context.db,
						workItem.orgId,
						workItem.projectId,
					)
				: undefined,
			listWorkCasesForWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: id,
			}),
			listWorkItemRelations(context.db, {
				orgId: workItem.orgId,
				workItemId: id,
				limit: 50,
			}),
			workItem.executorType === "tedi"
				? latestStartReceipts(context.db, {
						orgId: workItem.orgId,
						workItemIds: [id],
					}).then((receipts) => receipts.get(id))
				: undefined,
			workItem.executorType === "tedi" &&
			(workItem.disposition === "completed" ||
				typeof workItem.metadata?.repeatSeries === "string")
				? readRepeatRuns(context, workItem)
				: undefined,
			files(),
		]);
		const start = tediStartComment?.metadata?.receipt;
		const tediStart =
			isRecord(start) && start.kind === "delegate"
				? {
						conversationId:
							typeof start.conversationId === "string"
								? start.conversationId
								: undefined,
						failure:
							start.status === "failed" && typeof start.summary === "string"
								? start.summary
								: undefined,
					}
				: undefined;
		const [attempts, readiness] = (await runState) ?? [];
		const assignee = humanHandInAssignee(workItem);
		const submitter = workItem.handedInAt && workItem.metadata?.humanHandInBy;
		const open =
			workItem.disposition === "proposed" ||
			workItem.disposition === "accepted";
		const viewer =
			(open || assignee || typeof submitter === "string") &&
			context.authType === "user" &&
			!context.ownerHostSessionId &&
			!context.tediId &&
			!context.externalAgentPrincipalId
				? await verifiedActiveUserMembership(context, workItem.orgId).catch(
						() => null,
					)
				: null;
		const handInMember =
			assignee || typeof submitter === "string" ? viewer : null;
		const [canEditDetails, canWithdraw, canSetRepeat] = await Promise.all([
			open && canShowSpecificationEditor(context.db, workItem, viewer),
			viewer &&
				canWithdrawOwnProposal(context, workItem, {
					type: "user",
					id: viewer.userId,
				}),
			open &&
				!!viewer &&
				(viewer.role === "owner" ||
					viewer.role === "admin" ||
					(viewer.role === "member" &&
						repeatsOwnTask(context, workItem, { id: viewer.userId }))),
		]);
		return {
			workItem: workItemReadOutput(workItem),
			...(tediStart ? { tediStart } : {}),
			...(attempts?.status === "fulfilled"
				? { latestAttempt: attempts.value.data[0] ?? null }
				: {}),
			...(readiness
				? {
						readiness:
							readiness.status === "fulfilled" ? readiness.value : null,
					}
				: {}),
			relationPage: {
				relations: relationPage.relations.map(workRelationEdge),
				truncated: relationPage.truncated,
			},
			handedInByMe: !!handInMember && handInMember.userId === submitter,
			canHandIn:
				!!assignee &&
				!!handInMember &&
				handInMember.userId === assignee &&
				["member", "owner", "admin"].includes(handInMember.role),
			canEditDetails,
			canMoveDates:
				open &&
				!!viewer &&
				(viewer.role === "owner" ||
					viewer.role === "admin" ||
					viewer.userId === assignee ||
					(viewer.role === "member" &&
						setsTediRepeat(workItem, { id: viewer.userId }))),
			canSetRepeat,
			...(repeats
				? { canRepeat: await canShowRepeat(context, workItem, repeats.runs) }
				: {}),
			// A finished task that was never repeated is its own only run.
			...(repeats && repeats.runs.length > 1
				? {
						repeatRuns: repeats.runs,
						repeatRunsNextCursor: repeats.nextCursor,
					}
				: {}),
			canWithdraw: !!canWithdraw,
			canComplete: await canShowWorkItemCompletion(
				context,
				workItem,
				project ?? null,
			),
			canDecideEscalatedReview: await canShowEscalatedReviewDecision(
				context,
				workItem,
			),
			canRequestCheck: await canShowHistoricalCheckRequest(context, workItem),
			project: project
				? {
						id: project.id,
						name: project.name,
						description: project.description,
					}
				: null,
			epics: epics.map(({ metadata: _metadata, ...epic }) =>
				WorkCaseSchema.parse(epic),
			),
			...commentPage,
			...taskFiles,
			checklistStates,
			ownCommentIds: await ownCommentIds(
				context,
				workItem.orgId,
				commentPage.comments,
			),
			evidence: await Promise.all(
				evidencePage.data.map((row) => resolveWorkEvidenceRow(context, row)),
			),
			evidenceNextCursor: evidencePage.nextCursor
				? {
						at: evidencePage.nextCursor.submittedAt,
						id: evidencePage.nextCursor.id,
					}
				: null,
		};
	},
);

export const listCommentsProcedure = authOs.listComments
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(
			context,
			await resolveWorkItemId(context, input.id),
		);
		const scope = { orgId: workItem.orgId, workItemId: workItem.id };
		const focused = input.focusCommentId
			? await getWorkItemCommentById(context.db, input.focusCommentId, scope)
			: null;
		if (input.focusCommentId && !focused)
			throw createError(ErrorCodes.NOT_FOUND, "Comment not found on this task");
		const oldestFirst = input.order === "oldest";
		const { comments, commentCount, commentsNextCursor } =
			await listWorkItemCommentPage(context.db, {
				...scope,
				limit: input.limit ?? WORK_ITEM_COMMENT_PAGE_SIZE,
				cursor: focused
					? { id: focused.id, at: focused.createdAt }
					: input.cursor,
				includeCursor: focused !== null,
				oldestFirst,
				withTotal: oldestFirst,
			});
		return {
			comments,
			...(commentCount === null ? {} : { commentCount }),
			commentsNextCursor,
			ownCommentIds: await ownCommentIds(context, workItem.orgId, comments),
		};
	});

/** Comments the caller wrote; a caller with no comment identity owns none. */
async function ownCommentIds(
	context: Parameters<typeof verifiedWorkItemCommentAuthor>[0],
	orgId: string,
	comments: { id: string; authorType: string; authorId: string | null }[],
): Promise<string[]> {
	const author = await verifiedWorkItemCommentAuthor(
		context,
		orgId,
		undefined,
	).catch(() => null);
	if (!author?.authorId) return [];
	return comments
		.filter(
			(comment) =>
				comment.authorType === author.authorType &&
				comment.authorId === author.authorId,
		)
		.map((comment) => comment.id);
}

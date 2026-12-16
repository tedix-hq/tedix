import { verifiedWorkItemCommentAuthor } from "../work-items-principal";
import {
	assertNativeStewardCloseout,
	normalizeNativeStewardCloseoutInput,
} from "./delegated-closeout";
import { WorkCaseSchema } from "@tedix/api-contract/schemas/work-cases";
import { WORK_ITEM_COMMENT_PAGE_SIZE } from "@tedix/api-contract/schemas/work-item-comments";
import { type WorkItemRelationEdge } from "@tedix/api-contract/schemas/work-item-graph";
import { withAuthorization } from "../../orpc-authorization";
import { getProjectByIdForOrganization } from "@tedix/db/queries/projects";
import { listWorkCasesForWorkItem } from "@tedix/db/queries/work-items/cases";
import {
	listWorkItemChecklistStates,
	listWorkItemCommentPage,
} from "@tedix/db/queries/work-items/comments";
import { listWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import { listWorkItemRelations } from "@tedix/db/queries/work-items/relations";
import { resolveWorkEvidenceRow } from "../../../services/work-evidence-resolution";
import {
	canShowEscalatedReviewDecision,
	canShowHistoricalCheckRequest,
	canShowWorkItemCompletion,
} from "./operator-policy";
import {
	assertWorkItemAccess,
	authOs,
	resolveWorkItemId,
} from "./policy-helpers";
import { workItemReadOutput } from "./work-item-list";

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
		const workItem = await assertWorkItemAccess(context, id);
		const commentScope = { orgId: workItem.orgId, workItemId: id };
		const commentPageInput = {
			...commentScope,
			limit: WORK_ITEM_COMMENT_PAGE_SIZE,
			withTotal: true,
		};
		if ("view" in input && input.view) {
			return {
				workItem: workItemReadOutput(workItem),
				...(input.view === "comments"
					? await listWorkItemCommentPage(context.db, commentPageInput)
					: { comments: [], commentCount: null, commentsNextCursor: null }),
				project: null,
				epics: [],
				evidence: [],
				evidenceNextCursor: null,
			};
		}
		const relationLimit = 50;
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
			relations,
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
				limit: relationLimit + 1,
			}),
		]);
		return {
			workItem: workItemReadOutput(workItem),
			relationPage: {
				relations: relations.slice(0, relationLimit).map(workRelationEdge),
				truncated: relations.length > relationLimit,
			},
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
		const oldestFirst = input.order === "oldest";
		const { comments, commentCount, commentsNextCursor } =
			await listWorkItemCommentPage(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				limit: input.limit ?? WORK_ITEM_COMMENT_PAGE_SIZE,
				cursor: input.cursor,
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

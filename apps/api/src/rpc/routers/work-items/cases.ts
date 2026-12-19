import {
	countWorkCaseItems,
	detachWorkItemFromCase,
	linkWorkItemToCase,
	listWorkCaseItems,
	summarizeWorkCaseRunCost,
} from "@tedix/db/queries/work-items/case-items";
import {
	createWorkCase,
	moveWorkCase,
	reopenWorkCase,
	updateWorkCase,
} from "@tedix/db/queries/work-items/case-lifecycle";
import {
	addWorkCaseNote,
	workCaseNotes,
} from "@tedix/db/queries/work-items/case-notes";
import {
	getWorkCase,
	listWorkCases,
} from "@tedix/db/queries/work-items/case-reads";
import { listEpicWorkWaves } from "@tedix/db/queries/work-items/progress";
import {
	WorkCaseItemSchema,
	WorkCaseSchema,
} from "@tedix/api-contract/schemas/work-cases";
import { requireOrgId } from "../../org-scope";
import { verifiedWorkItemCommentAuthor } from "../work-items-principal";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { authOs } from "./work-authorization";
import {
	requireOwnerAdminWorkItemAuthor,
	verifiedWorkFactoryMutator,
} from "./access-guards";
import { rethrowWorkControlError } from "./work-item-errors";

const caseReadOs = authOs.use(AUTHZ.messagingRead);
const caseWriteOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Case handlers derive owner/admin or active agent mutation authority from the authenticated credential and bind every write to its organization",
		},
		"mcp:messaging.write",
	),
);

const caseManageOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Epic reopen and move require a verified active organization owner or admin",
		},
		"mcp:work.write",
	),
);

function rethrowCaseError(error: unknown): never {
	return rethrowWorkControlError(error, { transitionConflict: true });
}

function caseOutput(row: Awaited<ReturnType<typeof getWorkCase>>) {
	return WorkCaseSchema.parse({
		id: row.id,
		orgId: row.orgId,
		projectId: row.projectId,
		objectiveId: row.objectiveId,
		kind: row.kind,
		title: row.title,
		description: row.description,
		stage: row.stage,
		accountableOwnerType: row.accountableOwnerType,
		accountableOwnerId: row.accountableOwnerId,
		openedAt: row.openedAt,
		targetResolutionAt: row.targetResolutionAt,
		proofRef: row.proofRef,
		closedAt: row.closedAt,
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		version: row.version,
	});
}

function caseItemOutput(
	row: Awaited<ReturnType<typeof listWorkCaseItems>>["data"][number],
) {
	return WorkCaseItemSchema.parse({
		id: row.id,
		orgId: row.orgId,
		caseId: row.caseId,
		workItemId: row.workItemId,
		rationale: row.rationale,
		discoveredAt: row.discoveredAt,
	});
}

export const createCaseProcedure = caseWriteOs.createCase.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		await verifiedWorkFactoryMutator(context, orgId);
		const now = new Date().toISOString();
		try {
			return caseOutput(
				await createWorkCase(context.db, {
					id: crypto.randomUUID(),
					orgId,
					projectId: input.projectId,
					objectiveId: input.objectiveId,
					kind: input.kind,
					title: input.title,
					description: input.description,
					stage: input.stage,
					accountableOwnerType: input.accountableOwnerType,
					accountableOwnerId: input.accountableOwnerId,
					openedAt: input.openedAt ?? now,
					targetResolutionAt: input.targetResolutionAt,
					proofRef: input.proofRef,
					now,
				}),
			);
		} catch (error) {
			rethrowCaseError(error);
		}
	},
);

export const listCasesProcedure = caseReadOs.listCases.handler(
	async ({ input, context }) => {
		const limit = input?.limit ?? 50;
		const orgId = requireOrgId(context);
		const result = await listWorkCases(context.db, {
			orgId,
			projectId: input?.projectId,
			stages: input?.stages,
			limit,
			cursor: input?.cursor
				? { createdAt: input.cursor.at, id: input.cursor.id }
				: undefined,
		});
		const counts = await countWorkCaseItems(context.db, {
			orgId,
			caseIds: result.data.map((row) => row.id),
		});
		return {
			data: result.data.map((row) => {
				const {
					openItemCount = 0,
					finishedItemCount = 0,
					cancelledItemCount = 0,
				} = counts.get(row.id) ?? {};
				return {
					...caseOutput(row),
					openItemCount,
					finishedItemCount,
					cancelledItemCount,
					totalItemCount: openItemCount + finishedItemCount,
				};
			}),
			nextCursor: result.nextCursor
				? { at: result.nextCursor.createdAt, id: result.nextCursor.id }
				: null,
			...(result.total === undefined ? {} : { total: result.total }),
		};
	},
);

export const getCaseProcedure = caseReadOs.getCase.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		try {
			const workCase = await getWorkCase(context.db, {
				orgId,
				caseId: input.caseId,
			});
			const [items, runCost, timeline] = await Promise.all([
				listWorkCaseItems(context.db, {
					orgId,
					caseId: workCase.id,
					cursor: input.itemCursor,
					limit: input.itemLimit,
				}),
				summarizeWorkCaseRunCost(context.db, { orgId, caseId: workCase.id }),
				input.includeTimeline
					? listEpicWorkWaves(context.db, orgId, workCase.id)
					: undefined,
			]);
			return {
				workCase: caseOutput(workCase),
				runCost,
				notes: workCaseNotes(workCase),
				...(timeline && { timeline }),
				items: {
					data: items.data.map(caseItemOutput),
					nextCursor: items.nextCursor,
				},
			};
		} catch (error) {
			rethrowCaseError(error);
		}
	},
);

export const updateCaseProcedure = caseWriteOs.updateCase.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		await verifiedWorkFactoryMutator(context, orgId);
		try {
			return caseOutput(
				await updateWorkCase(context.db, {
					...input,
					orgId,
					now: new Date().toISOString(),
				}),
			);
		} catch (error) {
			rethrowCaseError(error);
		}
	},
);

export const addCaseCommentProcedure = caseWriteOs.addCaseComment.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const author = await verifiedWorkItemCommentAuthor(
			context,
			orgId,
			undefined,
		);
		try {
			return await addWorkCaseNote(context.db, {
				orgId,
				caseId: input.caseId,
				note: {
					id: crypto.randomUUID(),
					authorType: author.authorType,
					authorId: author.authorId,
					body: input.body,
					createdAt: new Date().toISOString(),
				},
			});
		} catch (error) {
			rethrowCaseError(error);
		}
	},
);

export const reopenCaseProcedure = caseManageOs.reopenCase.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		await requireOwnerAdminWorkItemAuthor(context, orgId, "Reopening an epic");
		try {
			return caseOutput(
				await reopenWorkCase(context.db, {
					...input,
					orgId,
					now: new Date().toISOString(),
				}),
			);
		} catch (error) {
			rethrowCaseError(error);
		}
	},
);

export const moveCaseProcedure = caseManageOs.moveCase.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		await requireOwnerAdminWorkItemAuthor(context, orgId, "Moving an epic");
		try {
			return caseOutput(
				await moveWorkCase(context.db, {
					...input,
					orgId,
					now: new Date().toISOString(),
				}),
			);
		} catch (error) {
			rethrowCaseError(error);
		}
	},
);

export const attachCaseWorkItemProcedure =
	caseWriteOs.attachCaseWorkItem.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		await verifiedWorkFactoryMutator(context, orgId);
		try {
			return caseItemOutput(
				await linkWorkItemToCase(context.db, {
					id: crypto.randomUUID(),
					orgId,
					caseId: input.caseId,
					workItemId: input.workItemId,
					rationale: input.rationale,
					discoveredAt: new Date().toISOString(),
				}),
			);
		} catch (error) {
			rethrowCaseError(error);
		}
	});

export const detachCaseWorkItemProcedure =
	caseWriteOs.detachCaseWorkItem.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const userId = await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Detaching Work from an epic",
		);
		try {
			return caseItemOutput(
				await detachWorkItemFromCase(context.db, {
					orgId,
					caseId: input.caseId,
					workItemId: input.workItemId,
					actor: { type: "user", id: userId },
					now: new Date().toISOString(),
				}),
			);
		} catch (error) {
			rethrowCaseError(error);
		}
	});

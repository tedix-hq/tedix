import { verifiedImplementationCloseout } from "./implementation-closeout";
import { normalizeNativeStewardCloseoutInput } from "./native-steward-closeout-validation";
import { prepareNativeStewardCloseout } from "./native-steward-closeout";
import { recordObservedLearningInteraction } from "../../../services/learning-interaction-recorder";
import { completeWorkItem } from "@tedix/db/queries/work-items/work-item-complete";
import { completeLandedWork } from "@tedix/db/queries/work-items/production-verification-closeout";
import { completeCheckedWork } from "@tedix/db/queries/work-items/landed-work-close";
import {
	awaitsHumanTaskOperator,
	workCompletionNeedsCheckNote,
} from "@tedix/api-contract/schemas/work-item-detail";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { verifiedActiveWorkActor } from "../work-items-principal";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { workItemStewardActor } from "./steward-policy";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { continueAfterCompletion } from "./repeating-task";
import { factoryOs } from "./work-authorization";
import { requireHandInReviewer } from "./work-item-review";

export async function recordWorkCompletedLearning(
	context: BaseContext,
	completed: Awaited<ReturnType<typeof assertWorkItemAccess>>,
) {
	await recordObservedLearningInteraction(context, {
		organizationId: completed.orgId,
		clientEventId: `work-outcome:${completed.id}:completed`,
		eventKind: "accepted",
		surface: "work_outcome",
		targetType: "work_item",
		targetId: completed.id,
		metadata: {
			decisionClass: completed.workKind,
			projectId: completed.projectId,
			outcome:
				!completed.deadline || !completed.completedAt
					? "completed"
					: Date.parse(completed.completedAt) <=
						  Date.parse(
								completed.deadline.length === 10
									? `${completed.deadline}T23:59:59.999Z`
									: completed.deadline,
						  )
						? "completed_on_time"
						: "completed_late",
			deadline: completed.deadline,
			completedAt: completed.completedAt,
		},
	});
}

export const completeProcedure = factoryOs.complete.handler(
	async ({ input, context }) => {
		const expectedHandInVersion =
			"expectedHandInVersion" in input
				? input.expectedHandInVersion
				: undefined;
		if (expectedHandInVersion !== undefined) {
			const item = await assertWorkItemAccess(context, input.id);
			const reviewerId = await requireHandInReviewer(context, item);
			try {
				const completed = await completeWorkItem(context.db, {
					orgId: item.orgId,
					workItemId: item.id,
					actor: { type: "user", id: reviewerId },
					expectedWorkItemVersion: expectedHandInVersion,
					requirePendingHandIn: true,
				});
				await recordWorkCompletedLearning(context, completed);
				await continueAfterCompletion(context, completed);
				return completed;
			} catch (error) {
				rethrowWorkItemWriteError(error);
			}
		}
		if ("note" in input && input.note !== undefined) {
			const item = await assertWorkItemAccess(context, input.id);
			const actor = await verifiedActiveWorkActor(context, item.orgId);
			if (actor.type !== "user")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an organization owner or admin can complete checked Work with a note",
				);
			const actorId = await requireOwnerAdminWorkItemAuthor(
				context,
				item.orgId,
				"Completion of checked Work",
			);
			try {
				const now = new Date().toISOString();
				const completed = await completeCheckedWork(
					context.db,
					item,
					actorId,
					input.note,
					now,
				);
				// A closed Fix also closes its landed low or medium risk original.
				if (
					completed.metadata?.reviewStep === "fix" &&
					completed.reviewOfWorkItemId
				)
					await completeLandedWork(context.db, {
						orgId: completed.orgId,
						now,
						workItemId: completed.reviewOfWorkItemId,
					}).catch((error: unknown) =>
						console.warn("[work-complete] original closeout failed", {
							workItemId: completed.reviewOfWorkItemId,
							error: error instanceof Error ? error.message : String(error),
						}),
					);
				await recordWorkCompletedLearning(context, completed);
				await continueAfterCompletion(context, completed);
				return completed;
			} catch (error) {
				rethrowWorkItemWriteError(error);
			}
		}
		const plain =
			"plainCompletion" in input ? input.plainCompletion : undefined;
		const request =
			"nativeStewardCloseout" in input &&
			input.nativeStewardCloseout !== undefined
				? normalizeNativeStewardCloseoutInput({
						nativeStewardCloseout: input.nativeStewardCloseout,
					})
				: {
						id: plain?.workItemId ?? input.id,
						nativeStewardCloseout: undefined,
					};
		const native = request.nativeStewardCloseout
			? await prepareNativeStewardCloseout(context, {
					id: request.id,
					nativeStewardCloseout: request.nativeStewardCloseout,
				})
			: null;
		const workItem =
			native?.item ?? (await assertWorkItemAccess(context, request.id));
		if (native?.completed) return workItem;
		if (plain) {
			const actor = await verifiedActiveWorkActor(context, workItem.orgId);
			if (
				workItem.orgId !== plain.orgId ||
				actor.type !== "user" ||
				actor.id !== plain.accountId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"This completion was saved by a different account.",
				);
			if (
				workItem.disposition !== "completed" &&
				(workItem.version !== plain.expectedVersion ||
					workItem.handedInAt ||
					awaitsHumanTaskOperator(workItem) ||
					workCompletionNeedsCheckNote(workItem))
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"The task changed. Review it before marking it complete.",
				);
		}
		const implementation =
			native || plain
				? null
				: await verifiedImplementationCloseout(context, workItem);
		const actor =
			implementation?.actor ??
			(await workItemStewardActor(context, workItem, "completion"));
		if (plain && workItem.disposition === "completed") return workItem;
		try {
			const completed = await completeWorkItem(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				actor,
				expectedWorkItemVersion:
					plain?.expectedVersion ??
					request.nativeStewardCloseout?.expectedWorkItemVersion ??
					workItem.version,
				nativeStewardCloseout: native?.fence ?? undefined,
				reclassifiedImplementationAttemptId: implementation?.attemptId,
				closingComment: implementation
					? {
							id: crypto.randomUUID(),
							body: `Classified as coding and completed after verifying commit ${implementation.commit} on main.`,
							metadata: {
								observationId: implementation.observationId,
								attemptId: implementation.attemptId,
								previousKind: "design",
							},
						}
					: (native?.closingComment ?? undefined),
				completedAt: new Date().toISOString(),
			});
			await recordWorkCompletedLearning(context, completed);
			await continueAfterCompletion(context, completed);
			return completed;
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

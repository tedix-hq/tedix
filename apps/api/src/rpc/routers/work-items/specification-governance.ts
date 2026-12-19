import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import {
	assertActiveWorkItemOwner,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import type { workItemSpecificationActor } from "./specification-policy";
import type { SpecificationUpdateInput } from "./specification-update-input";
import { renewedDeadlineAdoptsChild } from "./work-item-version-conflicts";

export async function validateSpecificationGovernance(
	context: BaseContext,
	workItem: WorkItem,
	input: SpecificationUpdateInput,
	actor: Awaited<ReturnType<typeof workItemSpecificationActor>>,
) {
	if (input.doneLooksLike !== undefined) {
		if (actor.type !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an owner or admin can change the done-when",
			);
		await requireOwnerAdminWorkItemAuthor(
			context,
			workItem.orgId,
			"Changing the done-when",
		);
	}
	let adoptChildDelegation = false;
	if (input.taskContractDeadline !== undefined) {
		if (actor.type !== "user")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an owner or admin can renew the task deadline",
			);
		await requireOwnerAdminWorkItemAuthor(
			context,
			workItem.orgId,
			"Renewing the task deadline",
		);
		adoptChildDelegation = await renewedDeadlineAdoptsChild(
			context.db,
			workItem,
			input.taskContractDeadline,
		);
	}
	if (
		actor.type !== "user" &&
		[
			actor.type === "tedi" ||
			("canAssignExecutor" in actor && actor.canAssignExecutor)
				? undefined
				: input.executorReference,
			"canMoveProject" in actor && actor.canMoveProject
				? undefined
				: input.projectId,
			input.riskLevel,
			input.workClass,
			input.purposeExceptionExpiresAt,
			input.requiredAuthorities,
			input.requiredCapabilities,
			input.accountableOwnerType,
			input.accountableOwnerId,
			input.stewardType,
			input.stewardId,
			input.delegationDepth,
			input.maxAttempts,
			input.rootWorkItemId,
			input.rootGoal,
			input.budgetShareMicros,
		].some((value) => value !== undefined)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Risk, admission requirements and ownership remain owner/admin controlled",
		);
	if (
		actor.type !== "user" &&
		input.laneDispatch &&
		(input.laneDispatch.executor !== undefined ||
			input.laneDispatch.model !== undefined)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The model requirement remains owner/admin controlled",
		);
	if (
		input.accountableOwnerType !== undefined ||
		input.accountableOwnerId !== undefined
	) {
		await assertActiveWorkItemOwner(
			context.db,
			workItem.orgId,
			input.accountableOwnerType === undefined
				? workItem.accountableOwnerType
				: input.accountableOwnerType,
			input.accountableOwnerId === undefined
				? workItem.accountableOwnerId
				: input.accountableOwnerId,
		);
	}
	return adoptChildDelegation;
}

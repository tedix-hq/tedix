import {
	assertValidWorkItemProject,
	purposeBoundingParent,
	resolveWorkItemPurpose,
} from "@tedix/db/queries/work-items/purpose";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { assertWorkItemAccess } from "./access-guards";
import type { SpecificationUpdateInput } from "./specification-update-input";
import { workItemProjectMovePurpose } from "./work-item-version-conflicts";

export async function resolveSpecificationPurposeUpdate(
	context: BaseContext,
	workItem: WorkItem,
	input: SpecificationUpdateInput,
): Promise<{
	objectiveId?: string | null;
	workClass?: WorkItem["workClass"];
	purposeExceptionExpiresAt?: string | null;
}> {
	const { projectId } = input;
	const movingProject =
		projectId !== undefined && projectId !== workItem.projectId;
	const repairingPurpose =
		input.workClass !== undefined ||
		input.purposeExceptionExpiresAt !== undefined;
	if (movingProject && repairingPurpose)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Move the project and repair purpose in separate updates",
		);
	if (movingProject)
		return workItemProjectMovePurpose(context, workItem, projectId);
	if (!repairingPurpose) return {};

	const useProjectObjective = input.workClass === "objective";
	if (
		!useProjectObjective &&
		(workItem.objectiveId ||
			(workItem.workClass &&
				input.workClass &&
				input.workClass !== workItem.workClass) ||
			(workItem.purposeExceptionExpiresAt &&
				input.purposeExceptionExpiresAt &&
				input.purposeExceptionExpiresAt < workItem.purposeExceptionExpiresAt))
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Purpose repair cannot replace an objective, change an existing class or shorten its window",
		);
	const project = workItem.projectId
		? await assertValidWorkItemProject(context.db, {
				orgId: workItem.orgId,
				projectId: workItem.projectId,
			})
		: null;
	if (useProjectObjective && !project?.objectiveId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			project
				? "This project's objective must be set before linking this Work item to it"
				: "This Work item must belong to a project with an objective",
		);
	if (useProjectObjective && input.purposeExceptionExpiresAt)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"An objective link cannot carry an exception expiry",
		);
	if (
		useProjectObjective &&
		workItem.objectiveId &&
		workItem.objectiveId !== project?.objectiveId
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Purpose repair cannot replace an objective",
		);
	const resolved = await resolveWorkItemPurpose(context.db, {
		orgId: workItem.orgId,
		now: new Date().toISOString(),
		workClass: input.workClass ?? workItem.workClass,
		purposeExceptionExpiresAt: useProjectObjective
			? null
			: (input.purposeExceptionExpiresAt ?? workItem.purposeExceptionExpiresAt),
		parent: workItem.parentWorkItemId
			? purposeBoundingParent(
					await assertWorkItemAccess(context, workItem.parentWorkItemId),
				)
			: null,
		project,
	});
	if (resolved.objectiveId && !useProjectObjective)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Operational repair cannot replace inherited objective context",
		);
	return resolved;
}

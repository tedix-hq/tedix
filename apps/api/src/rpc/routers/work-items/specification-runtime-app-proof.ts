import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { requireOwnerAdminWorkItemAuthor } from "./access-guards";
import type { SpecificationUpdateInput } from "./specification-update-input";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import {
	throwWorkItemVersionConflict,
	throwWorkItemVersionConflictIfChanged,
} from "./work-item-version-conflicts";

export async function updateRuntimeAppProof(
	context: BaseContext,
	workItem: WorkItem,
	input: SpecificationUpdateInput,
	runtimeAppProof: NonNullable<SpecificationUpdateInput["runtimeAppProof"]>,
) {
	const actor = {
		type: "user" as const,
		id: await requireOwnerAdminWorkItemAuthor(
			context,
			workItem.orgId,
			"Runtime app proof configuration",
		),
	};
	if (
		input.expectedWorkItemVersion === undefined ||
		Object.keys(input).some(
			(key) =>
				!["id", "expectedWorkItemVersion", "runtimeAppProof"].includes(key),
		)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Set the runtime app proof target separately with the exact Work version",
		);
	if (input.expectedWorkItemVersion !== workItem.version)
		await throwWorkItemVersionConflict(
			context,
			workItem,
			input.expectedWorkItemVersion,
		);
	if (workItem.workKind !== "coding" || workItem.disposition !== "accepted")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Runtime app proof requires accepted coding Work",
		);
	if (
		workItem.metadata?.artifactKind &&
		workItem.metadata.artifactKind !== "runtime_app_revision"
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Work already uses a different artifact proof type",
		);
	const { requireWorkspaceCollaboratorAccess } =
		await import("../../../services/workspace-collaborator-access");
	const { workspace } = await requireWorkspaceCollaboratorAccess(
		context,
		runtimeAppProof.workspaceId,
		"app.connect",
	);
	if (workspace.organizationId !== workItem.orgId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Runtime app proof must belong to the Work organization",
		);
	const { installedRuntimeAppProblem } = await import("./closeout-artifact");
	const problem = await installedRuntimeAppProblem(
		context,
		workItem.orgId,
		runtimeAppProof,
	);
	if (problem) throw createError(ErrorCodes.BAD_REQUEST, problem);
	try {
		return await updateWorkItemSpecification(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			actor,
			expectedWorkItemVersion: input.expectedWorkItemVersion,
			runtimeAppProof,
		});
	} catch (error) {
		await throwWorkItemVersionConflictIfChanged(
			context,
			workItem,
			input.expectedWorkItemVersion,
			error,
		);
		rethrowWorkItemWriteError(error);
	}
}

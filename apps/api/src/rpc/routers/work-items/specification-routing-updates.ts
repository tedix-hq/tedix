import { deriveWorkItemReadiness } from "@tedix/db/queries/work-items/readiness";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { requireOwnerAdminWorkItemAuthor } from "./access-guards";
import type { SpecificationUpdateInput } from "./specification-update-input";
import { workTriageAuthority } from "./triage-policy";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import {
	throwWorkItemVersionConflict,
	throwWorkItemVersionConflictIfChanged,
	workItemProjectMovePurpose,
} from "./work-item-version-conflicts";

export async function trySpecificationTriage(
	context: BaseContext,
	workItem: WorkItem,
	input: SpecificationUpdateInput,
) {
	if (
		!input.projectId ||
		!input.executorReference ||
		input.expectedWorkItemVersion === undefined ||
		Object.keys(input).some(
			(key) =>
				![
					"id",
					"projectId",
					"executorReference",
					"expectedWorkItemVersion",
				].includes(key),
		)
	)
		return;
	const triage = await workTriageAuthority(context, workItem, input.projectId, {
		projectOwnerCustody: true,
	});
	if (!triage) return;
	const executor = input.executorReference;
	if (
		executor.type !== "external_agent" ||
		!triage.grant.executors.some((id) => id === executor.id) ||
		(workItem.executorId &&
			(workItem.executorId !== executor.id ||
				workItem.executorType !== executor.type))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Triage must preserve an assigned executor and use an executor permitted by the project",
		);
	try {
		const purpose = await workItemProjectMovePurpose(
			context,
			workItem,
			input.projectId,
		);
		return await updateWorkItemSpecification(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			actor: triage.actor,
			projectId: input.projectId,
			executorReference: executor,
			...purpose,
			...(workItem.accountableOwnerId
				? {}
				: {
						accountableOwnerType: "tedi",
						accountableOwnerId: triage.actor.id,
					}),
			expectedWorkItemVersion: input.expectedWorkItemVersion,
			updatedAt: new Date().toISOString(),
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

export async function updateIdleReassignment(
	context: BaseContext,
	workItem: WorkItem,
	input: SpecificationUpdateInput,
	idleReassignment: NonNullable<SpecificationUpdateInput["idleReassignment"]>,
) {
	await requireOwnerAdminWorkItemAuthor(
		context,
		workItem.orgId,
		"Idle runner reassignment",
	);
	if (
		!input.executorReference ||
		input.executorReference.type !== "external_agent" ||
		!input.expectedWorkItemVersion ||
		Object.keys(input).some(
			(key) =>
				![
					"id",
					"executorReference",
					"expectedWorkItemVersion",
					"idleReassignment",
				].includes(key),
		)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"With idleReassignment, send only id (full UUID), idleReassignment (object), expectedWorkItemVersion (current positive integer), and executorReference ({ type: 'external_agent', id: '<local executor>' }). Send specification edits separately.",
		);
	if (input.expectedWorkItemVersion !== workItem.version)
		await throwWorkItemVersionConflict(
			context,
			workItem,
			input.expectedWorkItemVersion,
		);
	const { idleTargetCapabilities, reassignIdleWork } =
		await import("@tedix/db/queries/work-items/idle-reassignment");
	const executor = input.executorReference.id;
	const availableCapabilities = await idleTargetCapabilities(context.db, {
		orgId: workItem.orgId,
		executor,
		required: workItem.requiredCapabilities,
	});
	const readiness = await deriveWorkItemReadiness(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		availableCapabilities,
		derivedAt: new Date().toISOString(),
	});
	if (!readiness.ready)
		throw createError(
			ErrorCodes.CONFLICT,
			`Work is not startable: ${readiness.reasons[0]?.detail ?? readiness.state}`,
		);
	const { fromExecutor, routingPick, ...reassignment } = idleReassignment;
	try {
		return await reassignIdleWork(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			expectedVersion: input.expectedWorkItemVersion,
			executor,
			availableCapabilities,
			...reassignment,
			fromExecutor,
			routingPick,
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

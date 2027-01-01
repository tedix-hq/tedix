import {
	assertValidWorkItemProject,
	WorkItemProjectError,
	WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS,
} from "@tedix/db/queries/work-items/purpose";
import { taskContractRefusal } from "@tedix/db/queries/work-items/task-contract";
import { inheritedChildAuthority } from "@tedix/db/queries/work-items/child-delegation-authority";
import {
	getWorkItemSpecificationAuthor,
	listWorkItemVersionChanges,
} from "@tedix/db/queries/work-items/events";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import {
	type BaseContext,
	createError,
	createErrorWithData,
	ErrorCodes,
} from "../../orpc";
import { assertWorkItemAccess } from "./access-guards";

export async function throwWorkItemVersionConflict(
	context: BaseContext,
	workItem: { id: string; orgId: string; version: number },
	expectedWorkItemVersion: number,
): Promise<never> {
	const scope = {
		orgId: workItem.orgId,
		workItemId: workItem.id,
	};
	const [{ changes, truncated }, savedByName] = await Promise.all([
		listWorkItemVersionChanges(context.db, {
			...scope,
			afterVersion: expectedWorkItemVersion,
			throughVersion: workItem.version,
		}),
		expectedWorkItemVersion < workItem.version
			? readSpecificationAuthorName(context, scope, workItem.version).catch(
					() => null,
				)
			: null,
	]);
	throw createErrorWithData(ErrorCodes.CONFLICT, "Work changed before update", {
		expectedWorkItemVersion,
		currentWorkItemVersion: workItem.version,
		...(savedByName && { savedByName }),
		changes: changes.map((change) => ({
			workItemVersion: change.workItemVersion,
			eventType: change.eventType,
			changedFields: Array.isArray(change.changedFields)
				? change.changedFields
						.filter((field): field is string => typeof field === "string")
						.slice(0, 100)
				: [],
			occurredAt: change.occurredAt,
		})),
		changesTruncated: truncated,
	});
}

async function readSpecificationAuthorName(
	context: BaseContext,
	scope: { orgId: string; workItemId: string },
	version: number,
) {
	const id = await getWorkItemSpecificationAuthor(context.db, {
		...scope,
		version,
	});
	if (!id) return null;
	const member = await getMemberByCanonicalUserId(context.db, scope.orgId, id);
	const name = member?.name?.trim();
	return member?.status === "active" &&
		member.kind === "human" &&
		name &&
		name.length <= 100 &&
		!name.includes("@")
		? name
		: null;
}

export async function throwWorkItemVersionConflictIfChanged(
	context: BaseContext,
	workItem: { id: string; orgId: string; version: number },
	expectedWorkItemVersion: number,
	error: unknown,
): Promise<void> {
	if (!(error instanceof Error) || !("code" in error)) return;
	const conflict = error.code === "CONFLICT";
	const staleWrite =
		error.name === "WorkFactoryError" && error.code === "NOT_READY";
	if (!conflict && !staleWrite) return;
	const current = await assertWorkItemAccess(context, workItem.id);
	if (current.version !== workItem.version)
		await throwWorkItemVersionConflict(
			context,
			current,
			expectedWorkItemVersion,
		);
}

/**
 * A project move keeps the Work's purpose truthful: objective Work takes the
 * new project's objective.
 */
export async function workItemProjectMovePurpose(
	context: BaseContext,
	workItem: Awaited<ReturnType<typeof assertWorkItemAccess>>,
	projectId: string,
): Promise<{ objectiveId?: string | null }> {
	let project: { objectiveId: string | null };
	try {
		project = await assertValidWorkItemProject(context.db, {
			orgId: workItem.orgId,
			projectId,
		});
	} catch (error) {
		if (error instanceof WorkItemProjectError)
			throw createError(ErrorCodes.NOT_FOUND, "Project not found");
		throw error;
	}
	if (workItem.workClass !== "objective") return {};
	if (!project.objectiveId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Objective Work can move only to a project with an objective",
		);
	return { objectiveId: project.objectiveId };
}

/**
 * Checks an owner's renewed task deadline and says whether the owner must
 * take over a delegated child: once its parent run has ended or its parent's
 * terms no longer cover the new deadline, no delegation can admit it again.
 */
export async function renewedDeadlineAdoptsChild(
	db: Parameters<typeof taskContractRefusal>[0],
	workItem: Parameters<typeof taskContractRefusal>[1],
	deadline: string,
) {
	const now = new Date();
	const deadlineMs = Date.parse(deadline);
	if (
		deadlineMs <= now.getTime() ||
		deadlineMs > now.getTime() + WORK_ITEM_PURPOSE_EXCEPTION_MAX_MS
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A renewed task deadline must be in the future and no more than 30 days ahead",
		);
	const terms = workItem.acceptanceContract?.taskContract;
	if (!terms || !workItem.metadata?.childDelegation) return false;
	const renewed = {
		...workItem,
		acceptanceContract: {
			...workItem.acceptanceContract!,
			taskContract: { ...terms, deadline },
		},
	};
	if (await taskContractRefusal(db, renewed, now.toISOString())) return true;
	return inheritedChildAuthority(
		db,
		renewed,
		undefined,
		now.toISOString(),
	).then(
		() => false,
		(error: unknown) => {
			if (error instanceof Error && error.name === "WorkControlError")
				return true;
			throw error;
		},
	);
}

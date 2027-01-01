import { call } from "@orpc/server";
import { AppRuntimeWorkDueDateSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";
import { excludedAgentReviewProjectId } from "./agent-review-access";

async function requireProject(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
) {
	if (
		resource.organizationId !== context.organizationId ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "project" ||
		resource.connectionScope !== "tenant" ||
		resource.status !== "active" ||
		(await excludedAgentReviewProjectId(context, resource.organizationId)) ===
			resource.providerResourceId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Event prep requires a linked Work project",
		);
}

function belongsToApp(
	item: { projectId: string | null; workspaceId?: string | null },
	resource: OsWorkspaceResourceRow,
) {
	return (
		item.projectId === resource.providerResourceId &&
		(item.workspaceId == null || item.workspaceId === resource.workspaceId)
	);
}

function canMoveDate(item: Pick<WorkItem, "disposition" | "metadata">) {
	return (
		(item.disposition === "accepted" || item.disposition === "proposed") &&
		!item.metadata?.repeats
	);
}

export async function readAppPrepTasks(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	{ ids, limit, offset }: { ids?: string[]; limit: number; offset: number },
) {
	await requireProject(context, resource);
	const { getManyProcedure, listProcedure } =
		await import("../rpc/routers/work-items/work-item-list");
	const page = ids
		? null
		: await call(
				listProcedure,
				{
					projectId: resource.providerResourceId,
					openOnly: true,
					limit,
					offset,
				},
				{ context },
			);
	const items = ids
		? (await call(getManyProcedure, { ids }, { context })).items
		: (page?.data ?? []);
	return {
		rows: items
			.filter((item) => belongsToApp(item, resource) && canMoveDate(item))
			.map(({ id, title, dueDate, version }) => ({
				id,
				title,
				dueDate,
				version,
			})),
		nextOffset: page?.pagination.hasMore ? offset + limit : null,
	};
}

export async function setAppWorkDueDate(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
	input: unknown,
) {
	const { projectId, ...args } = AppRuntimeWorkDueDateSchema.parse(input);
	await requireProject(context, resource);
	if (projectId !== resource.providerResourceId)
		throw createError(ErrorCodes.FORBIDDEN, "Work project binding changed");
	const { assertWorkItemAccess } =
		await import("../rpc/routers/work-items/access-guards");
	const item = await assertWorkItemAccess(context, args.id);
	if (!belongsToApp(item, resource) || !canMoveDate(item))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"This task is unavailable for event prep",
		);
	const { updateSpecificationProcedure } =
		await import("../rpc/routers/work-items/work-item-update-specification");
	const { dueDate, version } = await call(updateSpecificationProcedure, args, {
		context,
	});
	return { dueDate, version };
}

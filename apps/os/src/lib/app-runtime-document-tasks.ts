import * as z from "zod";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { readOutputRevision } from "./app-runtime-output-readers";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { appRuntimePermission } from "@tedix/api-contract/utils/app-runtime";
import { boundOutputId } from "./app-runtime-slots";

const EditLinkedTask = CreateWorkItemInputSchema.pick({
	title: true,
	description: true,
})
	.partial()
	.extend({
		id: z.uuid(),
		expectedWorkItemVersion: z.number().int().positive(),
	})
	.strict()
	.refine(
		({ title, description }) =>
			title !== undefined || description !== undefined,
	);

export type LinkedTaskEdit = z.infer<typeof EditLinkedTask>;

const SourceSlot = z.strictObject({
	slot: z.string().min(1).max(100),
	sourceDocumentId: z.uuid(),
	task: EditLinkedTask.optional(),
});

export async function handleLinkedDocumentTasks(
	deps: AppRuntimeHostDeps,
	args: unknown,
	method: string,
): Promise<AppRuntimeHostResult> {
	const { context, documentTasks } = deps;
	const editing = method === "work.documentTasks.updateLinked";
	if (
		!documentTasks ||
		!context.capabilities?.includes("work.documentTasks.editLinked") ||
		!["owner", "build", "use"].includes(context.role) ||
		(editing &&
			(context.role === "use" || !window.navigator.userActivation?.isActive))
	)
		return { ok: false, error: "not_permitted" };

	const parsed = SourceSlot.safeParse(args);
	if (!parsed.success || editing !== Boolean(parsed.data.task))
		return { ok: false, error: "bad_arguments" };
	const { slot, sourceDocumentId, task } = parsed.data;
	if (
		!appRuntimePermission({ ...context, slot, operation: "outputs.read" })
			.allowed ||
		(await boundOutputId(deps, slot)) !== sourceDocumentId
	)
		return { ok: false, error: "not_permitted" };

	if (task) {
		const [linked] = await documentTasks.readLinked(sourceDocumentId, task.id);
		if (linked?.id !== task.id) return { ok: false, error: "not_permitted" };
		if (linked.version !== task.expectedWorkItemVersion)
			return { ok: false, error: "revision_conflict" };
		await documentTasks.updateLinked(task);
		return { ok: true, value: null };
	}
	return { ok: true, value: await documentTasks.readLinked(sourceDocumentId) };
}

const TaskInput = CreateWorkItemInputSchema.pick({
	sourceDocumentId: true,
	sourceDocumentTaskKey: true,
	title: true,
	description: true,
	dueDate: true,
	accountableOwnerId: true,
})
	.required({
		sourceDocumentId: true,
		sourceDocumentTaskKey: true,
		dueDate: true,
		accountableOwnerId: true,
	})
	.extend({
		slot: z.string().min(1).max(100),
		revisionId: z.uuid(),
		accountableOwnerId: z.string().min(1).max(300),
	})
	.strict();

export async function handleDocumentTasks(
	deps: AppRuntimeHostDeps,
	args: unknown,
	method: string,
): Promise<AppRuntimeHostResult> {
	const { context, documentTasks } = deps;
	if (
		!documentTasks ||
		!context.capabilities?.includes("work.documentTasks") ||
		!["owner", "build", "use"].includes(context.role)
	)
		return { ok: false, error: "not_permitted" };

	if (method === "work.documentTasks.list") {
		const parsed = z
			.strictObject({ sourceDocumentId: z.uuid() })
			.safeParse(args);
		if (!parsed.success) return { ok: false, error: "bad_arguments" };
		return {
			ok: true,
			value: await documentTasks.list(parsed.data.sourceDocumentId),
		};
	}

	if (context.role === "use" || !window.navigator.userActivation?.isActive)
		return { ok: false, error: "not_permitted" };
	const parsed = TaskInput.safeParse(args);
	if (!parsed.success) return { ok: false, error: "bad_arguments" };
	const { slot, revisionId, ...task } = parsed.data;
	const snapshot = await readOutputRevision(deps, { slot, fresh: true });
	if (!snapshot.ok) return snapshot;
	if (
		!isRecord(snapshot.value) ||
		!isRecord(snapshot.value.revision) ||
		snapshot.value.revision.id !== revisionId
	)
		return { ok: false, error: "revision_conflict" };

	return {
		ok: true,
		value: await documentTasks.create({
			...task,
			workspaceId: context.workspaceId,
			accountableOwnerType: "user",
		}),
	};
}

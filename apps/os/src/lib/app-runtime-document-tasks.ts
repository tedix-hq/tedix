import * as z from "zod";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { readOutputRevision } from "./app-runtime-output-readers";
import { isRecord } from "@tedix/api-contract/utils/is-record";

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

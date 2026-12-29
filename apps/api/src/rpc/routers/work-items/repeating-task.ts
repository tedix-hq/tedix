import type { TaskRepeat } from "@tedix/api-contract/utils/task-repeat";
import { fileNextCopy } from "@tedix/db/queries/work-items/repeating-tasks";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";

export function requireRepeatableTask(
	repeats: TaskRepeat,
	task: { executorType?: string | null; dueDate?: string | null },
) {
	if (task.executorType && task.executorType !== "human")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Only a task a person does can repeat. For an agent, add a schedule instead.",
		);
	if ("cron" in repeats && !task.dueDate)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose a due date first. It is the first day this task is due.",
		);
}

/** After a completion. If this fails, the scheduled job files the copy. */
export async function continueAfterCompletion(
	context: BaseContext,
	done: WorkItem,
): Promise<void> {
	try {
		await fileNextCopy(context.db, done, new Date());
	} catch (error) {
		console.warn("[repeating-tasks] next copy left to the scheduled job", {
			workItemId: done.id,
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

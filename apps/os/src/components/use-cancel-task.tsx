import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { plainWorkText } from "@/lib/work-detail";

type Task = Pick<WorkItem, "id" | "title">;

/** Cancelling one task, after asking: from a list row or the task's page. */
export function useCancelTask() {
	const client = useQueryClient();
	const [task, setTask] = useState<Task | null>(null);
	const [open, setOpen] = useState(false);
	const cancel = useMutation({
		mutationFn: ({ id }: Task) =>
			osApi.workItems.cancel({ id, reason: "Cancelled from Work" }),
		onSuccess: async () => {
			setOpen(false);
			toast.success("Task cancelled");
			await client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
	return {
		ask: (next: Task) => {
			cancel.reset();
			setTask(next);
			setOpen(true);
		},
		dialog: (
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title="Cancel this task?"
				description={
					task
						? `“${plainWorkText(task.title)}” stops and leaves the open list. You can’t reopen it here. Search for its title to see its runs and history.`
						: ""
				}
				confirmLabel="Cancel task"
				pendingLabel="Cancelling…"
				retryLabel="Try again"
				cancelLabel="Keep it"
				destructive
				isPending={cancel.isPending}
				error={cancel.error}
				onConfirm={() => task && cancel.mutate(task)}
			/>
		),
	};
}

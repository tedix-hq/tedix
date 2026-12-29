import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { taskRepeat } from "@tedix/api-contract/utils/task-repeat";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { plainWorkText } from "@/lib/work-detail";

type Task = Pick<WorkItem, "id" | "title"> &
	Partial<Pick<WorkItem, "metadata">>;

/** Cancelling one task, after asking: from a list row or the task's page. */
export function useCancelTask() {
	const client = useQueryClient();
	const [task, setTask] = useState<Task | null>(null);
	const [withdraw, setWithdraw] = useState(false);
	const [open, setOpen] = useState(false);
	const cancel = useMutation({
		mutationFn: ({ id }: Task) =>
			osApi.workItems.cancel({
				id,
				reason: withdraw ? "Withdrawn by the proposer" : "Cancelled from Work",
			}),
		onSuccess: async () => {
			setOpen(false);
			toast.success(withdraw ? "Proposal withdrawn" : "Task cancelled");
			await client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
	return {
		ask: (next: Task, ownProposal = false) => {
			cancel.reset();
			setWithdraw(ownProposal);
			setTask(next);
			setOpen(true);
		},
		dialog: (
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={withdraw ? "Withdraw your proposal?" : "Cancel this task?"}
				description={
					task
						? withdraw
							? `“${plainWorkText(task.title)}” leaves the list, and nobody needs to decide on it any more. You can propose it again later.`
							: `“${plainWorkText(task.title)}” stops and leaves the open list. Search for its title to see its runs and history.${taskRepeat(task.metadata) ? " It also stops repeating. To leave out only this one, skip it instead." : ""}`
						: ""
				}
				confirmLabel={withdraw ? "Withdraw proposal" : "Cancel task"}
				pendingLabel={withdraw ? "Withdrawing…" : "Cancelling…"}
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

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { taskRepeat } from "@tedix/api-contract/utils/task-repeat";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { offerUndo } from "@/lib/undo-toast";
import { plainWorkText } from "@/lib/work-detail";

type Task = Pick<WorkItem, "id" | "title" | "disposition" | "executorType"> &
	Partial<Pick<WorkItem, "metadata">>;

/** Only an accepted task that a person does can come back after a cancel. */
const canReopen = (task: Task) =>
	task.disposition === "accepted" && task.executorType === "human";

function wayBack(task: Task): string {
	const repeats = taskRepeat(task.metadata)
		? " It also stops repeating. To leave out only this one, skip it instead."
		: "";
	return `${
		canReopen(task)
			? "You can reopen it from its page: search for its title."
			: "You can’t undo this. Its runs and history stay on its page: search for its title."
	}${repeats}`;
}

/** Cancelling one task, after asking: from a list row or the task's page. */
export function useCancelTask() {
	const client = useQueryClient();
	const [task, setTask] = useState<Task | null>(null);
	const [withdraw, setWithdraw] = useState(false);
	const [open, setOpen] = useState(false);
	const reopen = useMutation({
		mutationFn: (cancelled: Pick<WorkItem, "id" | "version">) =>
			osApi.workItems.reopenHumanTask({
				id: cancelled.id,
				expectedWorkItemVersion: cancelled.version,
			}),
		onSuccess: () => {
			toast.success("Task reopened");
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
		onError: (error) =>
			toast.error("The task stays cancelled", {
				description: errorMessage(error, "Open its page and try again."),
			}),
	});
	const cancel = useMutation({
		mutationFn: ({ id }: Task) =>
			osApi.workItems.cancel({
				id,
				reason: withdraw ? "Withdrawn by the proposer" : "Cancelled from Work",
			}),
		onSuccess: async (cancelled, cancelledTask) => {
			setOpen(false);
			if (withdraw) toast.success("Proposal withdrawn");
			else if (canReopen(cancelledTask) && !taskRepeat(cancelledTask.metadata))
				offerUndo("Task cancelled", () => reopen.mutate(cancelled));
			else toast.success("Task cancelled");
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
							: `“${plainWorkText(task.title)}” stops and leaves the open list. ${wayBack(task)}`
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

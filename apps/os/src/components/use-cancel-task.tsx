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
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { plainWorkText } from "@/lib/work-detail";
import { germanCopy } from "@/shared/os-copy-de";

type Task = Pick<WorkItem, "id" | "title" | "disposition" | "executorType"> &
	Partial<Pick<WorkItem, "metadata">>;

/** Only an accepted task with someone to do it can come back after a cancel. */
const comesBack = (task: Task) =>
	task.disposition === "accepted" && Boolean(task.executorType);

const reopenedNotice = (task: Pick<Task, "executorType">) =>
	task.executorType === "human"
		? undefined
		: germanCopy(
				"Nothing runs until someone starts it.",
				"Ein Lauf startet erst, wenn jemand die Aufgabe startet.",
			);

function wayBack(task: Task, mayReopen: boolean): string {
	const repeats = taskRepeat(task.metadata)
		? germanCopy(
				" It also stops repeating. To leave out only this one, skip it instead.",
				" Auch die Wiederholung endet. Wenn du nur diese Ausführung auslassen möchtest, überspringe sie stattdessen.",
			)
		: "";
	const after = reopenedNotice(task);
	return `${
		!comesBack(task)
			? germanCopy(
					"You can’t undo this. Its runs and history stay on its page: search for its title.",
					"Du kannst das nicht rückgängig machen. Läufe und Verlauf bleiben auf der Aufgabenseite. Suche nach dem Titel, um sie zu öffnen.",
				)
			: mayReopen
				? `${germanCopy("You can reopen it from its page: search for its title.", "Du kannst die Aufgabe auf ihrer Seite erneut öffnen. Suche nach ihrem Titel.")}${after ? ` ${after}` : ""}`
				: germanCopy(
						"Only an organization owner or admin can reopen it.",
						"Nur die Administration oder der Eigentümer der Organisation kann sie erneut öffnen.",
					)
	}${repeats}`;
}

/** Cancelling one task, after asking: from a list row or the task's page. */
export function useCancelTask() {
	const client = useQueryClient();
	const role = useOsOperationalContext().data?.authority?.role;
	const mayReopen = role === "owner" || role === "admin";
	const [task, setTask] = useState<Task | null>(null);
	const [withdraw, setWithdraw] = useState(false);
	const [open, setOpen] = useState(false);
	const reopen = useMutation({
		mutationFn: (
			cancelled: Pick<WorkItem, "id" | "version" | "executorType">,
		) =>
			osApi.workItems.reopenTask({
				id: cancelled.id,
				expectedWorkItemVersion: cancelled.version,
			}),
		onSuccess: (reopened) => {
			const description = reopenedNotice(reopened);
			toast.success(
				germanCopy("Task reopened", "Aufgabe erneut geöffnet"),
				description ? { description } : undefined,
			);
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
		onError: (error) =>
			toast.error(
				germanCopy(
					"The task stays cancelled",
					"Die Aufgabe bleibt abgebrochen",
				),
				{
					description: errorMessage(
						error,
						germanCopy(
							"Open its page and try again.",
							"Öffne die Aufgabenseite und versuche es erneut.",
						),
					),
				},
			),
	});
	const cancel = useMutation({
		mutationFn: ({ id }: Task) =>
			osApi.workItems.cancel({
				id,
				reason: withdraw ? "Withdrawn by the proposer" : "Cancelled from Work",
			}),
		onSuccess: async (cancelled, cancelledTask) => {
			setOpen(false);
			if (withdraw)
				toast.success(
					germanCopy("Proposal withdrawn", "Vorschlag zurückgezogen"),
				);
			else if (
				mayReopen &&
				comesBack(cancelledTask) &&
				!taskRepeat(cancelledTask.metadata)
			)
				offerUndo(germanCopy("Task cancelled", "Aufgabe abgebrochen"), () =>
					reopen.mutate(cancelled),
				);
			else toast.success(germanCopy("Task cancelled", "Aufgabe abgebrochen"));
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
				title={
					withdraw
						? germanCopy(
								"Withdraw your proposal?",
								"Deinen Vorschlag zurückziehen?",
							)
						: germanCopy("Cancel this task?", "Diese Aufgabe abbrechen?")
				}
				description={
					task
						? withdraw
							? germanCopy(
									`“${plainWorkText(task.title)}” leaves the list, and nobody needs to decide on it any more. You can propose it again later.`,
									`„${plainWorkText(task.title)}“ verschwindet aus der Liste. Es muss niemand mehr darüber entscheiden. Du kannst den Vorschlag später erneut einreichen.`,
								)
							: `${germanCopy(`“${plainWorkText(task.title)}” stops and leaves the open list.`, `„${plainWorkText(task.title)}“ wird gestoppt und aus der Liste offener Aufgaben entfernt.`)} ${wayBack(task, mayReopen)}`
						: ""
				}
				confirmLabel={
					withdraw
						? germanCopy("Withdraw proposal", "Vorschlag zurückziehen")
						: germanCopy("Cancel task", "Aufgabe abbrechen")
				}
				pendingLabel={
					withdraw
						? germanCopy("Withdrawing…", "Wird zurückgezogen …")
						: germanCopy("Cancelling…", "Wird abgebrochen …")
				}
				retryLabel={germanCopy("Try again", "Erneut versuchen")}
				cancelLabel={germanCopy("Keep it", "Beibehalten")}
				destructive
				isPending={cancel.isPending}
				error={cancel.error}
				onConfirm={() => task && cancel.mutate(task)}
			/>
		),
	};
}

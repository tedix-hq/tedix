import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { germanCopy } from "@/shared/os-copy-de";

export function WorkspaceWorkArchiveDialog({
	open,
	items,
	restore,
	projectName,
	onClose,
}: {
	open: boolean;
	items: WorkItem[];
	restore: boolean;
	projectName: (id: string | null) => string;
	onClose: (changed: boolean) => void;
}) {
	const client = useQueryClient();
	const save = useMutation({
		mutationFn: () =>
			osApi.workItems.setCompletedArchive({
				archived: !restore,
				items: items.map(({ id, version, archivedAt }) => ({
					id,
					version,
					archivedAt: archivedAt ?? null,
				})),
			}),
		onSettled: () =>
			client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
		onSuccess: () => {
			toast.success(
				restore
					? germanCopy("Tasks restored", "Aufgaben wiederhergestellt")
					: germanCopy("Tasks archived", "Aufgaben archiviert"),
			);
			onClose(true);
		},
	});
	const close = () => {
		if (save.isPending) return;
		save.reset();
		onClose(false);
	};
	const count = items.length;
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) close();
			}}
		>
			<DialogContent size="sm">
				<DialogHeader>
					<DialogTitle>
						{restore
							? germanCopy(
									`Restore ${count} completed ${count === 1 ? "task" : "tasks"}?`,
									`${count} abgeschlossene Aufgaben wiederherstellen?`,
								)
							: germanCopy(
									`Archive ${count} completed ${count === 1 ? "task" : "tasks"}?`,
									`${count} abgeschlossene Aufgaben archivieren?`,
								)}
					</DialogTitle>
					<DialogDescription>
						{restore
							? germanCopy(
									"These tasks will return to the finished list with their completion, links, and history.",
									"Diese Aufgaben erscheinen wieder in der Liste der abgeschlossenen Aufgaben. Status, Links und Verlauf bleiben erhalten.",
								)
							: germanCopy(
									"These tasks will move to Archived tasks. Their completion, links, and history stay intact, and you can restore them there.",
									"Diese Aufgaben werden ins Archiv verschoben. Status, Links und Verlauf bleiben erhalten. Du kannst die Aufgaben dort wiederherstellen.",
								)}
					</DialogDescription>
				</DialogHeader>
				<ul
					className="max-h-40 list-disc overflow-y-auto ps-5 [overflow-wrap:anywhere]"
					aria-label={germanCopy("Selected tasks", "Ausgewählte Aufgaben")}
				>
					{items.map((item) => (
						<li key={item.id}>
							{item.title} · {projectName(item.projectId)}
						</li>
					))}
				</ul>
				{save.isError ? (
					<p role="alert">
						{errorMessage(
							save.error,
							germanCopy(
								"The change could not be confirmed. Close this window and review the task list.",
								"Die Änderung konnte nicht bestätigt werden. Schließe dieses Fenster und überprüfe die Aufgabenliste.",
							),
						)}
					</p>
				) : null}
				<DialogFooter>
					<Button variant="outline" disabled={save.isPending} onClick={close}>
						{germanCopy("Cancel", "Abbrechen")}
					</Button>
					<Button
						disabled={save.isPending || save.isError || !count}
						onClick={() => save.mutate()}
					>
						{restore
							? germanCopy("Restore tasks", "Aufgaben wiederherstellen")
							: germanCopy("Archive tasks", "Aufgaben archivieren")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { germanCopy } from "@/shared/os-copy-de";

export function WorkHumanHandIn({
	id,
	version,
}: {
	id: string;
	version: number;
}) {
	const [open, setOpen] = useState(false);
	const [note, setNote] = useState("");
	const client = useQueryClient();
	const submit = useMutation({
		mutationFn: () =>
			osApi.workItems.handInHumanTask({
				id,
				expectedVersion: version,
				note: note.trim() || undefined,
			}),
		onSuccess: () => {
			setOpen(false);
			return client.invalidateQueries({ queryKey: osQuery.workItems.key() });
		},
	});
	return (
		<>
			<Button onClick={() => setOpen(true)}>
				{germanCopy("Hand in", "Einreichen")}
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={germanCopy("Hand in this task?", "Diese Aufgabe einreichen?")}
				description={germanCopy(
					"The task stays open. Its reviewers can finish it or send it back with a note.",
					"Die Aufgabe bleibt offen. Die zuständigen Personen können sie abschließen oder mit einer Notiz zurückgeben.",
				)}
				confirmLabel={germanCopy("Hand in", "Einreichen")}
				pendingLabel={germanCopy("Handing in…", "Wird eingereicht …")}
				cancelLabel={germanCopy("Cancel", "Abbrechen")}
				isPending={submit.isPending}
				error={submit.error}
				onConfirm={() => submit.mutate()}
			>
				<Textarea
					aria-label={germanCopy(
						"Optional hand-in note",
						"Optionale Notiz zur Einreichung",
					)}
					placeholder={germanCopy(
						"Add a note (optional)",
						"Notiz hinzufügen (optional)",
					)}
					value={note}
					maxLength={4000}
					onChange={(event) => setNote(event.target.value)}
				/>
			</ConfirmDialog>
		</>
	);
}

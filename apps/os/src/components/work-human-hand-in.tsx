import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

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
			<Button onClick={() => setOpen(true)}>Hand in</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title="Hand in this task?"
				description="The task stays open. Its reviewers can finish it or send it back with a note."
				confirmLabel="Hand in"
				pendingLabel="Handing in…"
				isPending={submit.isPending}
				error={submit.error}
				onConfirm={() => submit.mutate()}
			>
				<Textarea
					aria-label="Optional hand-in note"
					placeholder="Add a note (optional)"
					value={note}
					maxLength={4000}
					onChange={(event) => setNote(event.target.value)}
				/>
			</ConfirmDialog>
		</>
	);
}

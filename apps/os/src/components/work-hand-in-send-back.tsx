import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { germanCopy } from "@/shared/os-copy-de";

export function WorkHandInSendBack({
	itemId,
	version,
	disabled,
}: {
	itemId: string;
	version: number;
	disabled?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const client = useQueryClient();
	const sendBack = useMutation({
		mutationFn: () =>
			osApi.workItems.sendBackHandIn({
				id: itemId,
				expectedHandInVersion: version,
				reason: reason.trim(),
			}),
		onSuccess: () => {
			setOpen(false);
			return client.invalidateQueries({
				queryKey: osQuery.workItems.key(),
			});
		},
	});
	return (
		<>
			<Button
				variant="outline"
				size="sm"
				disabled={disabled || sendBack.isPending}
				onClick={() => {
					sendBack.reset();
					setReason("");
					setOpen(true);
				}}
			>
				{germanCopy("Send back", "Zurückgeben")}
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title={germanCopy("Send this task back?", "Diese Aufgabe zurückgeben?")}
				description={germanCopy(
					"Whoever did it sees your remark on the task and can hand it in again.",
					"Wer die Aufgabe bearbeitet hat, sieht deine Anmerkung und kann sie erneut einreichen.",
				)}
				confirmLabel={germanCopy("Send back", "Zurückgeben")}
				pendingLabel={germanCopy("Sending back…", "Wird zurückgegeben …")}
				cancelLabel={germanCopy("Cancel", "Abbrechen")}
				isPending={sendBack.isPending}
				confirmDisabled={!reason.trim()}
				error={sendBack.error}
				onConfirm={() => sendBack.mutate()}
			>
				<Textarea
					aria-label={germanCopy(
						"Reason for sending back",
						"Grund für die Rückgabe",
					)}
					placeholder={germanCopy(
						"What needs to change?",
						"Was muss sich ändern?",
					)}
					value={reason}
					maxLength={4000}
					disabled={sendBack.isPending}
					onChange={(event) => setReason(event.target.value)}
				/>
			</ConfirmDialog>
		</>
	);
}

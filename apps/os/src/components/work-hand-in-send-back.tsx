import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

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
				Send back
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title="Send this Work back?"
				description="Your reason will be saved in task activity so the assignee can see what needs to change."
				confirmLabel="Send back"
				pendingLabel="Sending back…"
				isPending={sendBack.isPending}
				confirmDisabled={!reason.trim()}
				error={sendBack.error}
				onConfirm={() => sendBack.mutate()}
			>
				<Textarea
					aria-label="Reason for sending back"
					placeholder="What needs to change?"
					value={reason}
					maxLength={4000}
					disabled={sendBack.isPending}
					onChange={(event) => setReason(event.target.value)}
				/>
			</ConfirmDialog>
		</>
	);
}

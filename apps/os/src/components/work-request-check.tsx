import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";

/** Lets an owner or admin ask for an independent Check of a completed delivery. */
export function WorkRequestCheck({ itemId }: { itemId: string }) {
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const client = useQueryClient();
	const request = useMutation({
		mutationFn: () =>
			osApi.workItems.openHistoricalCheck({
				id: itemId,
				reason: reason.trim(),
			}),
		onSuccess: (check) => {
			setOpen(false);
			toast.success("Check asked for", {
				description: check?.id ? (
					<Link href={`/work/items/${check.id}`}>Open the check</Link>
				) : undefined,
			});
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
				disabled={request.isPending}
				onClick={() => {
					request.reset();
					setReason("");
					setOpen(true);
				}}
			>
				Ask for an independent check
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title="Have this result checked?"
				description="An agent that did not do the task looks at the result on its own. This task stays completed, and your reason is saved with it."
				confirmLabel="Ask for a check"
				pendingLabel="Requesting…"
				isPending={request.isPending}
				confirmDisabled={!reason.trim()}
				error={request.error}
				onConfirm={() => request.mutate()}
			>
				<Textarea
					aria-label="What to check"
					placeholder="What should the check look at?"
					value={reason}
					maxLength={4000}
					disabled={request.isPending}
					onChange={(event) => setReason(event.target.value)}
				/>
			</ConfirmDialog>
		</>
	);
}

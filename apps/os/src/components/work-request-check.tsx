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
			toast.success("Check requested", {
				description: check?.id ? (
					<Link href={`/work/items/${check.id}`}>Open Check</Link>
				) : undefined,
			});
			return client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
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
				Request a Check
			</Button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title="Request a Check of this delivery?"
				description="A new Check item looks at the finished delivery on its own. The existing completion stays as it is. Your reason is saved in Work activity."
				confirmLabel="Request a Check"
				pendingLabel="Requesting…"
				isPending={request.isPending}
				confirmDisabled={!reason.trim()}
				error={request.error}
				onConfirm={() => request.mutate()}
			>
				<Textarea
					aria-label="Reason for requesting a Check"
					placeholder="What should the Check look at?"
					value={reason}
					maxLength={4000}
					disabled={request.isPending}
					onChange={(event) => setReason(event.target.value)}
				/>
			</ConfirmDialog>
		</>
	);
}

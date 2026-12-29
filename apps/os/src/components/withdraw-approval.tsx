import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";

/** Lets whoever asked for an approval take the request back. */
export function WithdrawApproval({
	id,
	disabled,
}: {
	id: string;
	disabled?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const client = useQueryClient();
	const withdraw = useMutation({
		mutationFn: () => osApi.tediApprovals.cancel({ id }),
		// Also after a refusal: someone may have answered in the meantime.
		onSettled: () =>
			client.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
		onSuccess: () => setOpen(false),
	});
	return (
		<>
			<Button
				type="button"
				size="sm"
				variant="ghost"
				disabled={disabled || withdraw.isPending || withdraw.isSuccess}
				onClick={() => setOpen(true)}
			>
				Withdraw request
			</Button>
			<ConfirmDialog
				title="Withdraw this request?"
				description="Nothing runs, and nobody is asked any more. If you still need it later, ask again."
				confirmLabel="Withdraw request"
				pendingLabel="Withdrawing…"
				open={open}
				onOpenChange={(next) => {
					if (!withdraw.isPending) setOpen(next);
				}}
				onConfirm={() => withdraw.mutate()}
				isPending={withdraw.isPending}
				error={withdraw.error?.message ?? null}
			/>
		</>
	);
}

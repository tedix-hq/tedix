import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";

/** Tedix platform admins: reset the whole organization's usage this month. */
export function ResetOrganizationUsage() {
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const reasonId = useId();
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: () =>
			osApi.billing.resetCreditUsage({
				subjectKind: "organization",
				reason: reason.trim() || undefined,
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: billingOverviewQueryOptions().queryKey,
			});
			setOpen(false);
			toast.success("This month's usage was reset");
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (mutation.isPending) return;
				if (next) {
					mutation.reset();
					setReason("");
				}
				setOpen(next);
			}}
		>
			<DialogTrigger render={<Button variant="outline" />}>
				Reset usage
			</DialogTrigger>
			<DialogContent>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						mutation.mutate();
					}}
				>
					<DialogHeader>
						<DialogTitle>Reset this month's usage</DialogTitle>
						<DialogDescription>
							Gives the organization its plan's included credits for this month
							again and sets every tedi's and member's usage back to 0, so
							stopped work can run right away. Credit packs already used stay
							used and pay-as-you-go spend still counts toward its cap. The
							reset is recorded in the audit log.
						</DialogDescription>
					</DialogHeader>
					<div className="grid gap-2">
						<Label htmlFor={reasonId}>Reason (optional)</Label>
						<Input
							id={reasonId}
							value={reason}
							maxLength={500}
							onChange={(event) => setReason(event.target.value)}
						/>
					</div>
					{mutation.isError && (
						<Text tone="error">
							{errorMessage(mutation.error, "The usage could not be reset")}
						</Text>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={mutation.isPending}
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={mutation.isPending}
							loading={mutation.isPending}
						>
							Reset usage
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

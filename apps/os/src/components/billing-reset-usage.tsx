import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type {
	BillingSubjectGroup,
	BillingSubjectRow,
} from "@/components/billing-table";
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
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { formatCredits } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";

/** Clear one tedi's or member's usage this period inside the existing pool. */
export function ResetUsage({
	row,
	group,
}: {
	row: BillingSubjectRow;
	group: BillingSubjectGroup;
}) {
	const [open, setOpen] = useState(false);
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: () =>
			osApi.billing.resetCreditUsage({
				subjectKind: group === "tedis" ? "tedi" : "member",
				subjectKey: row.id,
			}),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: billingOverviewQueryOptions().queryKey,
			});
			setOpen(false);
			toast.success(`Usage reset for ${row.name}`);
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (mutation.isPending) return;
				if (next) mutation.reset();
				setOpen(next);
			}}
		>
			<DialogTrigger
				render={
					<Button variant="ghost" aria-label={`Reset usage for ${row.name}`} />
				}
			>
				Reset usage
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Reset usage for {row.name}</DialogTitle>
					<DialogDescription>
						Sets this month's {formatCredits(row.usedCredits)} used back to 0,
						so their monthly cap starts over now. No credits are added: the
						organization's remaining credits stay the same. The reset is
						recorded in the audit log.
					</DialogDescription>
				</DialogHeader>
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
						type="button"
						disabled={mutation.isPending}
						loading={mutation.isPending}
						onClick={() => mutation.mutate()}
					>
						Reset usage
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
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
	open,
	onOpenChange,
}: {
	row: BillingSubjectRow;
	group: BillingSubjectGroup;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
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
			onOpenChange(false);
			toast.success(`Usage reset for ${row.name}`);
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!mutation.isPending) onOpenChange(next);
			}}
		>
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
						onClick={() => onOpenChange(false)}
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

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	MAX_MEMBER_TOP_UP_CREDITS,
	type TopUpMemberCreditsInput,
} from "@tedix/api-contract/schemas/billing-credits";
import { useId, useState } from "react";
import type { BillingSubjectRow } from "@/components/billing-table";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { formatCount, formatCredits } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";

/**
 * Grant extra credits to one member for the rest of this month. Mount it anew
 * each time it opens: a retry in one dialog repeats the same grant, and only
 * opening the dialog again can give another.
 */
export function TopUpMember({
	row,
	open,
	onOpenChange,
}: {
	row: BillingSubjectRow;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [value, setValue] = useState("");
	const [dialogId] = useState(() => crypto.randomUUID());
	const inputId = useId();
	const errorId = useId();
	const queryClient = useQueryClient();
	const trimmed = value.trim();
	const credits = Number(trimmed);
	const valid =
		trimmed !== "" &&
		Number.isInteger(credits) &&
		credits > 0 &&
		credits <= MAX_MEMBER_TOP_UP_CREDITS;
	const showError = !valid && trimmed !== "";
	const mutation = useMutation({
		mutationFn: (input: TopUpMemberCreditsInput) =>
			osApi.billing.topUpMember(input),
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: billingOverviewQueryOptions().queryKey,
			});
			onOpenChange(false);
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
					<DialogTitle>Top up {row.name}</DialogTitle>
					<DialogDescription>
						Adds credits on top of their monthly cap for the rest of this
						billing period. The grant is recorded with who made it.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (valid && !mutation.isPending) {
							mutation.mutate({
								userId: row.id,
								credits,
								idempotencyKey: `${dialogId}:${credits}`,
							});
						}
					}}
				>
					<div className="grid gap-2">
						<Label htmlFor={inputId}>Extra credits</Label>
						<Input
							id={inputId}
							type="number"
							inputMode="numeric"
							min={1}
							step={1}
							placeholder="Credits to add"
							value={value}
							aria-invalid={showError}
							aria-describedby={showError ? errorId : undefined}
							disabled={mutation.isPending}
							onChange={(event) => setValue(event.target.value)}
						/>
					</div>
					{(row.topUpCredits ?? 0) > 0 && (
						<Text>
							Already topped up this month:{" "}
							{formatCredits(row.topUpCredits ?? 0)}.
						</Text>
					)}
					{showError && (
						<Text id={errorId} tone="error">
							Enter a whole number of credits, up to{" "}
							{formatCount(MAX_MEMBER_TOP_UP_CREDITS)}.
						</Text>
					)}
					{mutation.isError && (
						<Text tone="error">
							{errorMessage(mutation.error, "The top-up could not be saved")}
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
							type="submit"
							disabled={!valid || mutation.isPending}
							loading={mutation.isPending}
						>
							Top up
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

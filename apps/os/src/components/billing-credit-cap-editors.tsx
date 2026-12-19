import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactElement, type ReactNode, useId, useState } from "react";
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
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { parseCreditCap } from "@/lib/billing-credits";
import { formatCount } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";

/** One tedi's or member's own monthly cap. */
export function EditCap({
	row,
	group,
	maxCap,
}: {
	row: BillingSubjectRow;
	group: BillingSubjectGroup;
	maxCap: number;
}) {
	return (
		<CreditCapDialog
			trigger={
				<Button variant="ghost" aria-label={`Edit cap for ${row.name}`} />
			}
			triggerLabel="Edit"
			title={`Edit cap for ${row.name}`}
			description="Leave the cap empty to remove it."
			placeholder="No cap"
			submitLabel="Save cap"
			saveErrorFallback="The cap could not be saved"
			currentCap={row.monthlyCapCredits}
			maxCap={maxCap}
			save={(monthlyCapCredits) =>
				osApi.billing.setCreditCaps(
					group === "tedis"
						? { tediCaps: [{ tediId: row.id, monthlyCapCredits }] }
						: { memberCaps: [{ userId: row.id, monthlyCapCredits }] },
				)
			}
		/>
	);
}

/** The default cap members without their own cap row fall under. */
export function EditDefaultMemberCap({
	defaultCap,
	maxCap,
}: {
	defaultCap: number | null;
	maxCap: number;
}) {
	return (
		<CreditCapDialog
			trigger={<Button variant="outline" size="sm" />}
			triggerLabel={
				defaultCap === null
					? "Set default member cap"
					: `Default cap: ${formatCount(defaultCap)}`
			}
			title="Default member cap"
			description="Applies to every member without their own cap. Leave empty for no default."
			placeholder="No default cap"
			submitLabel="Save default"
			saveErrorFallback="The default cap could not be saved"
			currentCap={defaultCap}
			maxCap={maxCap}
			save={(defaultMemberCapCredits) =>
				osApi.billing.setCreditCaps({ defaultMemberCapCredits })
			}
		/>
	);
}

function CreditCapDialog({
	trigger,
	triggerLabel,
	title,
	description,
	placeholder,
	submitLabel,
	saveErrorFallback,
	currentCap,
	maxCap,
	save,
}: {
	trigger: ReactElement;
	triggerLabel: ReactNode;
	title: string;
	description: string;
	placeholder: string;
	submitLabel: string;
	saveErrorFallback: string;
	currentCap: number | null;
	maxCap: number;
	save: (monthlyCapCredits: number | null) => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	const [value, setValue] = useState("");
	const inputId = useId();
	const errorId = useId();
	const queryClient = useQueryClient();
	const parsed = parseCreditCap(value, maxCap);
	const dirty = parsed.ok && parsed.monthlyCapCredits !== currentCap;
	const mutation = useMutation({
		mutationFn: save,
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: billingOverviewQueryOptions().queryKey,
			});
			setOpen(false);
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (mutation.isPending) return;
				if (next) {
					setValue(currentCap === null ? "" : String(currentCap));
					mutation.reset();
				}
				setOpen(next);
			}}
		>
			<DialogTrigger render={trigger}>{triggerLabel}</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						if (dirty && !mutation.isPending)
							mutation.mutate(parsed.monthlyCapCredits);
					}}
				>
					<Label htmlFor={inputId}>Monthly cap (credits)</Label>
					<Input
						id={inputId}
						type="number"
						inputMode="numeric"
						min={0}
						step={1}
						placeholder={placeholder}
						value={value}
						aria-invalid={!parsed.ok}
						aria-describedby={parsed.ok ? undefined : errorId}
						disabled={mutation.isPending}
						onChange={(event) => setValue(event.target.value)}
					/>
					{!parsed.ok && (
						<Text id={errorId} tone="error">
							{parsed.message}
						</Text>
					)}
					{mutation.isError && (
						<Text tone="error">
							{errorMessage(mutation.error, saveErrorFallback)}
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
							disabled={!dirty || mutation.isPending}
							loading={mutation.isPending}
						>
							{submitLabel}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MAX_MEMBER_TOP_UP_CREDITS } from "@tedix/api-contract/schemas/billing-credits";
import { useId, useState } from "react";
import { BillingCard } from "@/components/billing-card";
import {
	BillingTable,
	billingSubjectRows,
	type BillingSubjectGroup,
	type BillingSubjectRow,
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
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { type CreditUsage, parseCreditCap } from "@/lib/billing-credits";
import { formatCount, formatCredits } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";

const GROUPS = { tedis: "Tedis", members: "Members" } as const;

export function BillingCreditCaps({ credits }: { credits: CreditUsage }) {
	const [group, setGroup] = useState<BillingSubjectGroup>("tedis");
	const [search, setSearch] = useState("");
	const searchTerm = search.trim().toLowerCase();
	const rows = billingSubjectRows(credits, group)
		.filter(({ name }) => name.toLowerCase().includes(searchTerm))
		.sort((a, b) => a.name.localeCompare(b.name));
	const maxCap = credits.includedCredits + credits.topUpCredits;

	return (
		<BillingCard
			title="Monthly credit caps"
			description="Set how many credits a tedi or member can use each month."
			bodyClassName="p-0"
		>
			<div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
				<Select
					items={GROUPS}
					value={group}
					onValueChange={(value) => value && setGroup(value)}
				>
					<SelectTrigger
						size="sm"
						className="w-full sm:w-28 sm:shrink-0"
						aria-label="Show caps for"
					>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="tedis">Tedis</SelectItem>
						<SelectItem value="members">Members</SelectItem>
					</SelectContent>
				</Select>
				<Input
					size="sm"
					className="sm:max-w-80 sm:flex-1"
					aria-label="Search by name"
					placeholder="Search by name"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
				/>
				{group === "members" && (
					<EditDefaultMemberCap
						defaultCap={credits.defaultMemberCapCredits}
						maxCap={maxCap}
					/>
				)}
			</div>
			<BillingTable
				key={JSON.stringify([group, searchTerm])}
				data={rows}
				rowKey="id"
				emptyTitle="No accounts match your search."
				columns={[
					{ header: "Name", accessor: "name" },
					{
						header: "Credits used",
						accessor: (row) => formatCredits(row.usedCredits),
						align: "right",
					},
					{
						header: "Monthly cap",
						accessor: (row) => {
							if (row.monthlyCapCredits === null) return "No cap";
							const suffix = row.usesDefaultCap ? " (default)" : "";
							const topUp =
								(row.topUpCredits ?? 0) > 0
									? ` +${formatCount(row.topUpCredits ?? 0)} top-up`
									: "";
							return `${formatCredits(row.monthlyCapCredits)}${topUp}${suffix}`;
						},
						align: "right",
					},
					{
						header: "Actions",
						accessor: (row) => (
							<span className="inline-flex items-center gap-1">
								<EditCap row={row} group={group} maxCap={maxCap} />
								{group === "members" && <TopUpMember row={row} />}
								{row.usedCredits > 0 && <ResetUsage row={row} group={group} />}
							</span>
						),
						align: "right",
					},
				]}
			/>
		</BillingCard>
	);
}

function EditCap({
	row,
	group,
	maxCap,
}: {
	row: BillingSubjectRow;
	group: BillingSubjectGroup;
	maxCap: number;
}) {
	const [open, setOpen] = useState(false);
	const [value, setValue] = useState("");
	const inputId = useId();
	const errorId = useId();
	const queryClient = useQueryClient();
	const parsed = parseCreditCap(value, maxCap);
	const dirty = parsed.ok && parsed.monthlyCapCredits !== row.monthlyCapCredits;
	const mutation = useMutation({
		mutationFn: (monthlyCapCredits: number | null) =>
			osApi.billing.setCreditCaps(
				group === "tedis"
					? { tediCaps: [{ tediId: row.id, monthlyCapCredits }] }
					: { memberCaps: [{ userId: row.id, monthlyCapCredits }] },
			),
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
					setValue(
						row.monthlyCapCredits === null ? "" : String(row.monthlyCapCredits),
					);
					mutation.reset();
				}
				setOpen(next);
			}}
		>
			<DialogTrigger
				render={
					<Button variant="ghost" aria-label={`Edit cap for ${row.name}`} />
				}
			>
				Edit
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Edit cap for {row.name}</DialogTitle>
					<DialogDescription>
						Leave the cap empty to remove it.
					</DialogDescription>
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
						placeholder="No cap"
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
							{errorMessage(mutation.error, "The cap could not be saved")}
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
							Save cap
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** The default cap members without their own cap row fall under. */
function EditDefaultMemberCap({
	defaultCap,
	maxCap,
}: {
	defaultCap: number | null;
	maxCap: number;
}) {
	const [open, setOpen] = useState(false);
	const [value, setValue] = useState("");
	const inputId = useId();
	const errorId = useId();
	const queryClient = useQueryClient();
	const parsed = parseCreditCap(value, maxCap);
	const dirty = parsed.ok && parsed.monthlyCapCredits !== defaultCap;
	const mutation = useMutation({
		mutationFn: (defaultMemberCapCredits: number | null) =>
			osApi.billing.setCreditCaps({ defaultMemberCapCredits }),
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
					setValue(defaultCap === null ? "" : String(defaultCap));
					mutation.reset();
				}
				setOpen(next);
			}}
		>
			<DialogTrigger render={<Button variant="outline" size="sm" />}>
				{defaultCap === null
					? "Set default member cap"
					: `Default cap: ${formatCount(defaultCap)}`}
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Default member cap</DialogTitle>
					<DialogDescription>
						Applies to every member without their own cap. Leave empty for no
						default.
					</DialogDescription>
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
						placeholder="No default cap"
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
							{errorMessage(
								mutation.error,
								"The default cap could not be saved",
							)}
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
							Save default
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

/** Grant extra credits to one member for the rest of this month. */
function TopUpMember({ row }: { row: BillingSubjectRow }) {
	const [open, setOpen] = useState(false);
	const [value, setValue] = useState("");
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
		mutationFn: (amount: number) =>
			osApi.billing.topUpMember({
				userId: row.id,
				credits: amount,
				idempotencyKey: crypto.randomUUID(),
			}),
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
					setValue("");
					mutation.reset();
				}
				setOpen(next);
			}}
		>
			<DialogTrigger
				render={<Button variant="ghost" aria-label={`Top up ${row.name}`} />}
			>
				Top up
			</DialogTrigger>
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
						if (valid && !mutation.isPending) mutation.mutate(credits);
					}}
				>
					<Label htmlFor={inputId}>Extra credits</Label>
					<Input
						id={inputId}
						type="number"
						inputMode="numeric"
						min={1}
						step={1}
						placeholder="Credits to add"
						value={value}
						aria-invalid={!valid}
						aria-describedby={showError ? errorId : undefined}
						disabled={mutation.isPending}
						onChange={(event) => setValue(event.target.value)}
					/>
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
							onClick={() => setOpen(false)}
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

/** Clear one tedi's or member's usage this period inside the existing pool. */
function ResetUsage({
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

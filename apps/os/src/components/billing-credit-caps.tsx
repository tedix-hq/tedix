import { Fragment, useEffect, useRef, useState } from "react";
import { BillingCard } from "@/components/billing-card";
import {
	EditCap,
	EditDefaultMemberCap,
} from "@/components/billing-credit-cap-editors";
import { TopUpMember } from "@/components/billing-member-top-up";
import { ResetUsage } from "@/components/billing-reset-usage";
import {
	BillingTable,
	billingSubjectRows,
	type BillingSubjectGroup,
	type BillingSubjectRow,
} from "@/components/billing-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import type { CreditUsage } from "@/lib/billing-credits";
import { formatCount, formatCredits } from "@/lib/format";

type RowAction = "cap" | "top-up" | "reset";

/** "5,000 credits +500 top-up (default)", or "No cap". */
function capLabel(row: BillingSubjectRow) {
	if (row.monthlyCapCredits === null) return "No cap";
	const topUp = row.topUpCredits
		? ` +${formatCount(row.topUpCredits)} top-up`
		: "";
	return `${formatCredits(row.monthlyCapCredits)}${topUp}${row.usesDefaultCap ? " (default)" : ""}`;
}

const GROUPS = { tedis: "Tedis", members: "Members" } as const;

export function BillingCreditCaps({ credits }: { credits: CreditUsage }) {
	const target = useRef<HTMLDivElement>(null);
	const [group, setGroup] = useState<BillingSubjectGroup>(() =>
		window.location.hash === "#monthly-credit-caps-members"
			? "members"
			: "tedis",
	);
	// The card loads after the browser has tried to scroll to the fragment.
	useEffect(() => {
		const card = target.current;
		if (card && window.location.hash === "#" + card.id)
			card.scrollIntoView({ block: "start" });
	}, []);
	const [search, setSearch] = useState("");
	const searchTerm = search.trim().toLowerCase();
	const rows = billingSubjectRows(credits, group)
		.filter(({ name }) => name.toLowerCase().includes(searchTerm))
		.sort((a, b) => a.name.localeCompare(b.name));
	const maxCap = credits.includedCredits + credits.topUpCredits;
	// The row and action stay after closing, so the dialog keeps its content
	// while it leaves. `id` gives every opening a new dialog.
	const [dialog, setDialog] = useState<{
		id: number;
		action: RowAction;
		row: BillingSubjectRow;
		open: boolean;
	}>();
	const openDialog = (action: RowAction, row: BillingSubjectRow) =>
		setDialog((last) => ({ id: (last?.id ?? 0) + 1, action, row, open: true }));
	const dialogProps = dialog && {
		row: dialog.row,
		open: dialog.open,
		onOpenChange: (open: boolean) =>
			setDialog((last) => last && { ...last, open }),
	};
	const actionsLabel = (row: BillingSubjectRow) => `Actions for ${row.name}`;
	const rowActions = (row: BillingSubjectRow) => (
		<>
			<DropdownMenuItem onClick={() => openDialog("cap", row)}>
				Edit cap
			</DropdownMenuItem>
			{group === "members" && (
				<DropdownMenuItem onClick={() => openDialog("top-up", row)}>
					Top up
				</DropdownMenuItem>
			)}
			{row.usedCredits > 0 && (
				<DropdownMenuItem onClick={() => openDialog("reset", row)}>
					Reset usage
				</DropdownMenuItem>
			)}
		</>
	);

	return (
		<div
			ref={target}
			id={`monthly-credit-caps-${group}`}
			className="scroll-mt-6"
		>
			<BillingCard
				title="Monthly credit caps"
				description="Set how many credits a tedi or member can use each month. Tedix sets credits aside before each reply, so a very small cap can stop replies before any credits are used."
				bodyClassName="p-0"
			>
				<div className="flex flex-col gap-3 pb-4 sm:flex-row sm:items-center">
					<Select
						items={GROUPS}
						value={group}
						onValueChange={(value) => value && setGroup(value)}
					>
						<SelectTrigger
							className="w-full sm:w-32 sm:shrink-0"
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
							accessor: capLabel,
							align: "right",
						},
					]}
					rowActions={rowActions}
					rowActionsLabel={actionsLabel}
					collectionLabel="Monthly credit caps"
					collectionItem={(row) => (
						<li className="flex items-center gap-2 py-2 ps-4 pe-1">
							<div className="min-w-0 flex-1">
								<Text as="p" className="truncate">
									{row.name}
								</Text>
								<Text as="p" role="label" tone="secondary">
									{formatCredits(row.usedCredits)} used ·{" "}
									{row.monthlyCapCredits === null
										? "No cap"
										: `Cap: ${capLabel(row)}`}
								</Text>
							</div>
							<RowActionsMenu label={actionsLabel(row)}>
								{rowActions(row)}
							</RowActionsMenu>
						</li>
					)}
				/>
				{dialog && dialogProps && (
					<Fragment key={dialog.id}>
						{dialog.action === "cap" ? (
							<EditCap {...dialogProps} group={group} maxCap={maxCap} />
						) : dialog.action === "top-up" ? (
							<TopUpMember {...dialogProps} />
						) : (
							<ResetUsage {...dialogProps} group={group} />
						)}
					</Fragment>
				)}
			</BillingCard>
		</div>
	);
}

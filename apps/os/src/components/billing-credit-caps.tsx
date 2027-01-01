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
	byCapUse,
	capUse,
	type BillingSubjectGroup,
	type BillingSubjectRow,
} from "@/components/billing-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { Badge } from "@/components/kumo/badge";
import { Meter } from "@/components/kumo/meter";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import type { CreditUsage } from "@/lib/billing-credits";
import { formatCount, formatCredits, formatPercentPoints } from "@/lib/format";

type RowAction = "cap" | "top-up" | "reset";

/** "5,000 credits +500 top-up (default)", or "No cap". */
function capLabel(row: BillingSubjectRow) {
	if (row.monthlyCapCredits === null) return "No cap";
	const topUp = row.topUpCredits
		? ` +${formatCount(row.topUpCredits)} top-up`
		: "";
	return `${formatCredits(row.monthlyCapCredits)}${topUp}${row.usesDefaultCap ? " (default)" : ""}`;
}

/** Marks a cap that is used up, or soon will be. */
function CapBadge({ row }: { row: BillingSubjectRow }) {
	const state = capUse(row)?.state;
	if (state === "reached") return <Badge variant="error">At cap</Badge>;
	return state === "near" ? <Badge variant="warning">Near cap</Badge> : null;
}

function CapMeter({ row }: { row: BillingSubjectRow }) {
	const use = capUse(row);
	if (!use) return null;
	const label = formatPercentPoints(use.percent);
	return (
		<Meter
			label={`${row.name}: ${label} of the cap used`}
			hideLabel
			value={use.percent}
			getAriaValueText={() => label}
		/>
	);
}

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
		.sort(byCapUse);
	// The number says whether the other list needs a look too.
	const groupOption = (value: BillingSubjectGroup, label: string) => {
		const tight = billingSubjectRows(credits, value).filter(
			(row) => (capUse(row)?.state ?? "ok") !== "ok",
		).length;
		return {
			value,
			label: tight ? `${label} · ${formatCount(tight)} near or at cap` : label,
		};
	};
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
				description="Closest to the cap first. Set how many credits a tedi or member can use each month. Tedix sets credits aside before each reply, so a very small cap can stop replies before any credits are used."
				bodyClassName="p-0"
			>
				<div className="flex flex-col gap-3 pb-4 sm:flex-row sm:flex-wrap sm:items-center">
					<SegmentedControl
						ariaLabel="Show caps for"
						value={group}
						onValueChange={setGroup}
						options={[
							groupOption("tedis", "Tedis"),
							groupOption("members", "Members"),
						]}
					/>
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
						{
							header: "Name",
							accessor: (row) => (
								<span className="flex flex-wrap items-center gap-2">
									{row.name}
									<CapBadge row={row} />
								</span>
							),
						},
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
						{
							header: "Share of cap used",
							accessor: (row) => {
								const use = capUse(row);
								return use ? (
									<div className="grid min-w-28 gap-1">
										<span className="tabular-nums">
											{formatPercentPoints(use.percent)}
										</span>
										<CapMeter row={row} />
									</div>
								) : (
									"—"
								);
							},
						},
					]}
					rowActions={rowActions}
					rowActionsLabel={actionsLabel}
					collectionLabel="Monthly credit caps"
					collectionItem={(row) => (
						<li className="flex items-center gap-2 py-2 ps-4 pe-1">
							<div className="grid min-w-0 flex-1 gap-1">
								<div className="flex min-w-0 items-center gap-2">
									<Text as="p" className="truncate">
										{row.name}
									</Text>
									<CapBadge row={row} />
								</div>
								<Text as="p" role="label" tone="secondary">
									{formatCredits(row.usedCredits)} used ·{" "}
									{row.monthlyCapCredits === null
										? "No cap"
										: `Cap: ${capLabel(row)}`}
								</Text>
								<CapMeter row={row} />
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

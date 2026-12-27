import { useState, useEffect, useRef } from "react";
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
} from "@/components/billing-table";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import type { CreditUsage } from "@/lib/billing-credits";
import { formatCount, formatCredits } from "@/lib/format";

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
									{row.usedCredits > 0 && (
										<ResetUsage row={row} group={group} />
									)}
								</span>
							),
							align: "right",
						},
					]}
				/>
			</BillingCard>
		</div>
	);
}

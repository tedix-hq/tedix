import { useState } from "react";
import { accountStatus } from "@/components/account-list-model";
import {
	AccountRowsTable,
	AvailableAccountsTable,
	type AccountTableRow,
} from "@/components/account-tables";
import type { AccountListProps } from "@/components/account-list-props";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { PageSection, SectionTitle } from "@/components/kumo/page";

export function AccountList(props: AccountListProps) {
	const visibleGroups = props.visibleGroups ?? props.groups;
	const active = visibleGroups.filter(
		(group) => group.status.kind !== "available",
	);
	const available = visibleGroups.filter(
		(group) => group.status.kind === "available",
	);
	const groupsByProvider = new Map(
		props.groups.map((group) => [group.provider.appId, group]),
	);
	const sections: Record<
		"connected" | "attention" | "unchecked",
		AccountTableRow[]
	> = {
		connected: [],
		attention: [],
		unchecked: [],
	};
	for (const group of active) {
		for (const row of group.accounts) {
			const { kind } = accountStatus(row);
			if (kind === "available") continue;
			sections[kind].push({
				key: JSON.stringify([group.provider.appId, row.connectionInstanceId]),
				group: groupsByProvider.get(group.provider.appId) ?? group,
				row,
			});
		}
	}
	const defaultOpen = Boolean(props.availableOpen) || active.length === 0;
	const [availableSection, setAvailableSection] = useState({
		defaultOpen,
		open: defaultOpen,
	});
	if (availableSection.defaultOpen !== defaultOpen) {
		setAvailableSection({ defaultOpen, open: defaultOpen });
	}
	return (
		<>
			{(
				[
					["Connected accounts", sections.connected],
					["Needs attention", sections.attention],
					["Status not verified", sections.unchecked],
				] as const
			).map(
				([label, rows]) =>
					rows.length > 0 && (
						<PageSection key={label} aria-label={label}>
							<SectionTitle>{label}</SectionTitle>
							<AccountRowsTable {...props} label={label} rows={rows} />
						</PageSection>
					),
			)}
			{available.length > 0 && (
				<PageSection aria-label="Available to connect">
					<Collapsible
						open={availableSection.open}
						onOpenChange={(open) => setAvailableSection({ defaultOpen, open })}
					>
						<CollapsibleDefaultTrigger>
							Available to connect
							<span className="ms-1.5 text-kumo-subtle tabular-nums">
								{" "}
								{available.length}
							</span>
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="mt-2">
								<AvailableAccountsTable {...props} available={available} />
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
				</PageSection>
			)}
		</>
	);
}

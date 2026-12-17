import { useId, useState } from "react";
import {
	AvailableAccountsTable,
	ConnectedAccountsTable,
} from "@/components/account-tables";
import type { AccountListProps } from "@/components/account-list-props";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { PageSection, SectionTitle } from "@/components/kumo/page";

export function AccountList(props: AccountListProps) {
	const connectedHeading = useId();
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
			{active.length > 0 && (
				<PageSection aria-labelledby={connectedHeading}>
					<SectionTitle id={connectedHeading}>Connected accounts</SectionTitle>
					<ConnectedAccountsTable
						{...props}
						label="Connected accounts"
						rows={active.flatMap((group) =>
							group.accounts.map((row) => ({
								key: JSON.stringify([
									group.provider.appId,
									row.connectionInstanceId,
								]),
								group: groupsByProvider.get(group.provider.appId) ?? group,
								row,
							})),
						)}
					/>
				</PageSection>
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

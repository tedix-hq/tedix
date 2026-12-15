import { useId, useState } from "react";
import { AccountGroupRow, AvailableRow } from "@/components/account-rows";
import type { AccountListProps } from "@/components/account-list-props";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Collection, PageSection, SectionTitle } from "@/components/kumo/page";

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
	const [showAvailable, setShowAvailable] = useState(false);
	const availableOpen =
		showAvailable || props.availableOpen || active.length === 0;
	return (
		<>
			{active.length > 0 && (
				<PageSection aria-labelledby={connectedHeading}>
					<SectionTitle id={connectedHeading}>Connected accounts</SectionTitle>
					<Collection aria-labelledby={connectedHeading}>
						{active.flatMap((group) =>
							group.accounts.map((row) => (
								<AccountGroupRow
									key={JSON.stringify([
										group.provider.appId,
										row.connectionInstanceId,
									])}
									{...props}
									group={groupsByProvider.get(group.provider.appId) ?? group}
									row={row}
								/>
							)),
						)}
					</Collection>
				</PageSection>
			)}
			{available.length > 0 && (
				<PageSection aria-label="Available to connect">
					<Collapsible open={availableOpen} onOpenChange={setShowAvailable}>
						<CollapsibleDefaultTrigger>
							Available to connect
							<span className="ms-1.5 text-kumo-subtle tabular-nums">
								{" "}
								{available.length}
							</span>
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<Collection aria-label="Available to connect" className="mt-2">
								{available.map((group) => (
									<AvailableRow
										key={group.provider.appId}
										{...props}
										group={group}
									/>
								))}
							</Collection>
						</CollapsibleDefaultContent>
					</Collapsible>
				</PageSection>
			)}
		</>
	);
}

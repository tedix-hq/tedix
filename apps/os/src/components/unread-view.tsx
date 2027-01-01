import {
	unreadItemAsks,
	type WorkspaceUnreadItem,
} from "@tedix/api-contract/schemas/workspace-unread";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { germanCopy } from "@/shared/os-copy-de";

type UnreadView = "all" | "asks" | "updates";

/**
 * Splits unread notices into the ones to act on and the ones to know about.
 * With only one of the two there is nothing to choose, so every notice shows
 * and `views` is null.
 */
export function useUnreadView<
	Group extends { items: readonly WorkspaceUnreadItem[] },
>(groups: Group[], partial = false) {
	const [chosen, setChosen] = useState<UnreadView>("all");
	const items = groups.flatMap((group) => group.items);
	const asks = items.filter(unreadItemAsks).length;
	const updates = items.length - asks;
	const split = asks > 0 && updates > 0;
	const view = split ? chosen : "all";
	const count = (value: number) => `${value}${partial ? "+" : ""}`;
	return {
		filteredCount:
			view === "all" ? undefined : view === "asks" ? asks : updates,
		groups:
			view === "all"
				? groups
				: groups.flatMap((group) => {
						const shown = group.items.filter(
							(item) => unreadItemAsks(item) === (view === "asks"),
						);
						return shown.length ? [{ ...group, items: shown }] : [];
					}),
		views: split ? (
			<SegmentedControl<UnreadView>
				ariaLabel={germanCopy(
					"Filter unread notices",
					"Ungelesene Mitteilungen filtern",
				)}
				compact
				value={view}
				onValueChange={setChosen}
				options={[
					{ value: "all", label: germanCopy("All", "Alle") },
					{
						value: "asks",
						label: `${germanCopy("To act on", "Zu erledigen")} ${count(asks)}`,
					},
					{
						value: "updates",
						label: `${germanCopy("Updates", "Neuigkeiten")} ${count(updates)}`,
					},
				]}
			/>
		) : null,
	};
}

/** Marks a notice that leaves the person something to do. */
export function UnreadAskBadge({ item }: { item: WorkspaceUnreadItem }) {
	return unreadItemAsks(item) ? (
		<Badge className="shrink-0" variant="warning">
			{germanCopy("To act on", "Zu erledigen")}
		</Badge>
	) : null;
}

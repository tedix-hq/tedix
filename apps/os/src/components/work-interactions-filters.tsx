import { KumoTabs } from "@/components/kumo/tabs";
import { germanCopy } from "@/shared/os-copy-de";

export type WorkQuestionsView = {
	view: "inbox" | "outbox" | "audit";
	state: "open" | "all";
};

export function WorkInteractionsFilters({
	search,
	onViewChange,
	onStateChange,
}: {
	search: WorkQuestionsView;
	onViewChange: (view: WorkQuestionsView["view"]) => void;
	onStateChange: (state: WorkQuestionsView["state"]) => void;
}) {
	return (
		<div className="flex flex-wrap gap-2">
			<KumoTabs
				variant="underline"
				aria-label={germanCopy("Request view", "Anfragenansicht")}
				value={search.view}
				onValueChange={(value) =>
					onViewChange(value as WorkQuestionsView["view"])
				}
				tabs={[
					{ value: "inbox", label: germanCopy("Assigned to me", "An mich") },
					{ value: "outbox", label: germanCopy("Requested by me", "Von mir") },
					{ value: "audit", label: germanCopy("Organization", "Organisation") },
				]}
			/>
			<KumoTabs
				aria-label="Status"
				value={search.state}
				onValueChange={(state) =>
					onStateChange(state === "open" ? "open" : "all")
				}
				tabs={[
					{ value: "open", label: germanCopy("Open", "Offen") },
					{ value: "all", label: germanCopy("All", "Alle") },
				]}
			/>
		</div>
	);
}

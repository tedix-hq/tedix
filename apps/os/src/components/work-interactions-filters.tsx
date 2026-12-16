import { KumoTabs } from "@/components/kumo/tabs";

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
				aria-label="Request view"
				value={search.view}
				onValueChange={(value) =>
					onViewChange(value as WorkQuestionsView["view"])
				}
				tabs={[
					{ value: "inbox", label: "Assigned to me" },
					{ value: "outbox", label: "Requested by me" },
					{ value: "audit", label: "Organization" },
				]}
			/>
			<KumoTabs
				aria-label="Status"
				value={search.state}
				onValueChange={(state) =>
					onStateChange(state === "open" ? "open" : "all")
				}
				tabs={[
					{ value: "open", label: "Open" },
					{ value: "all", label: "All" },
				]}
			/>
		</div>
	);
}

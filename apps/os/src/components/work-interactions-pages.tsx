import { decisionOutcome } from "@/lib/decision-outcome";
import { useEffect, useState } from "react";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "@/components/kumo/button";
import { ListLayout } from "@/components/kumo/page-shell";
import { InteractionRequestForm } from "@/components/work-interaction-request-form";
import {
	WorkInteractionsFilters,
	type WorkQuestionsView,
} from "@/components/work-interactions-filters";
import { WorkInteractionsList } from "@/components/work-interactions-list";
import { useCursorPaging } from "./work-operations-shared";

/** Work → Needs you → Questions: requests for input, yours and others'. */
export function WorkInteractionsPage({
	search,
	onSearchChange,
}: {
	search: WorkQuestionsView;
	onSearchChange: (next: WorkQuestionsView) => void;
}) {
	const paging = useCursorPaging<{ at: string; id: string }>();
	useOsLocale();
	const listView = search.view;
	useEffect(() => {
		paging.reset();
	}, [listView, search.state]);
	const setListView = (view: WorkQuestionsView["view"]) =>
		onSearchChange({ view, state: search.state });
	const [interactionFormOpen, setInteractionFormOpen] = useState(false);
	return (
		<ListLayout
			filters={
				<WorkInteractionsFilters
					search={search}
					onViewChange={(view) => {
						paging.reset();
						setListView(view);
					}}
					onStateChange={(state) => {
						paging.reset();
						onSearchChange({ view: listView, state });
					}}
				/>
			}
			toolbar={
				<Button
					variant={interactionFormOpen ? "outline" : "default"}
					onClick={() => setInteractionFormOpen((open) => !open)}
					aria-expanded={interactionFormOpen}
					aria-controls="ask-for-input-form"
				>
					{interactionFormOpen
						? germanCopy("Close form", "Formular schließen")
						: germanCopy("Ask for input", "Rückfrage stellen")}
				</Button>
			}
		>
			<InteractionRequestForm
				open={interactionFormOpen}
				onCreated={() => {
					paging.reset();
					setListView("outbox");
					setInteractionFormOpen(false);
				}}
			/>
			<WorkInteractionsList search={search} paging={paging} />
		</ListLayout>
	);
}

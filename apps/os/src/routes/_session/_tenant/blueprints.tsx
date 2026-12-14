import { createFileRoute } from "@tanstack/react-router";
import {
	BLUEPRINT_GALLERY_LIMIT,
	BLUEPRINTS_LIST_LIMIT,
	blueprintGalleryQueryOptions,
	blueprintListQueryOptions,
} from "@/lib/query-options/workspaces";
import { ListPending } from "@/routes/-pending";
import { BlueprintsPage } from "@/components/blueprints-page";

/** `?install=<id>` arrives from a shared blueprint page's "Use this blueprint". */
function validateBlueprintsSearch(search: Record<string, unknown>): {
	install?: string;
	view?: "explore";
} {
	return {
		...(typeof search.install === "string" && search.install
			? { install: search.install }
			: {}),
		...(search.view === "explore" ? { view: "explore" as const } : {}),
	};
}

export const Route = createFileRoute("/_session/_tenant/blueprints")({
	validateSearch: validateBlueprintsSearch,
	// Render the list skeleton while its data loads, even on a direct visit.
	loader: ({ context }) => {
		void context.queryClient.prefetchQuery({
			...blueprintListQueryOptions(BLUEPRINTS_LIST_LIMIT),
			retry: false,
		});
		void context.queryClient.prefetchQuery({
			...blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT),
			retry: false,
		});
	},
	component: function BlueprintsRoute() {
		const { install, view } = Route.useSearch();
		return (
			<BlueprintsPage
				key={`${install ?? ""}:${view ?? ""}`}
				install={install}
				initialView={view}
			/>
		);
	},
	pendingComponent: ListPending,
});

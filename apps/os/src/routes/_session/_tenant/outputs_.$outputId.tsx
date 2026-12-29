import { createFileRoute } from "@tanstack/react-router";
import { OutputDetailPage } from "@/components/output-detail";
import { OutputDetailPending } from "@/components/output-detail-pending";
import { READ_ONLY_OUTPUT_VIEW } from "@/lib/output-navigation";
import { parseOutputPassage } from "@/lib/output-passage";

export const Route = createFileRoute("/_session/_tenant/outputs_/$outputId")({
	// `?view=read` keeps the saved file here instead of opening its editor.
	validateSearch: (
		search: Record<string, unknown>,
	): {
		view?: typeof READ_ONLY_OUTPUT_VIEW;
		passage?: string;
		cell?: string;
	} => ({
		...(search.view === READ_ONLY_OUTPUT_VIEW
			? {
					view: READ_ONLY_OUTPUT_VIEW,
					cell:
						typeof search.cell === "string" &&
						/^\d{1,16}:\d{1,2}:\d{1,5}:\d{1,3}$/.test(search.cell)
							? search.cell
							: undefined,
				}
			: {}),
		...(typeof search.passage === "string" && parseOutputPassage(search.passage)
			? { passage: search.passage }
			: {}),
	}),
	loader: ({ context, params }) =>
		import("@/lib/workspace-route-loaders").then(({ prefetchOutputRoute }) =>
			prefetchOutputRoute(context.queryClient, params.outputId),
		),
	component: OutputDetailPage,
	pendingComponent: OutputDetailPending,
});

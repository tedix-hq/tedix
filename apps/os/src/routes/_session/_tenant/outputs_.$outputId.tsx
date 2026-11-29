import { createFileRoute } from "@tanstack/react-router";
import { OutputDetailPage } from "@/components/output-detail";
import { prefetchOutputRoute } from "@/lib/os-route-loaders";
import { READ_ONLY_OUTPUT_VIEW } from "@/lib/output-navigation";
import { DetailPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/outputs_/$outputId")({
	// `?view=read` keeps the saved file here instead of opening its editor.
	validateSearch: (
		search: Record<string, unknown>,
	): { view?: typeof READ_ONLY_OUTPUT_VIEW } =>
		search.view === READ_ONLY_OUTPUT_VIEW
			? { view: READ_ONLY_OUTPUT_VIEW }
			: {},
	loader: ({ context, params }) =>
		prefetchOutputRoute(context.queryClient, params.outputId),
	component: OutputDetailPage,
	pendingComponent: DetailPending,
});

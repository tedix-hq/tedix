import { createFileRoute } from "@tanstack/react-router";
import { OutputDetailPage } from "@/components/output-detail";
import { OutputDetailPending } from "@/components/output-detail-pending";
import { READ_ONLY_OUTPUT_VIEW } from "@/lib/output-navigation";

export const Route = createFileRoute("/_session/_tenant/outputs_/$outputId")({
	// `?view=read` keeps the saved file here instead of opening its editor.
	validateSearch: (
		search: Record<string, unknown>,
	): { view?: typeof READ_ONLY_OUTPUT_VIEW } =>
		search.view === READ_ONLY_OUTPUT_VIEW
			? { view: READ_ONLY_OUTPUT_VIEW }
			: {},
	loader: ({ context, params }) =>
		import("@/lib/workspace-route-loaders").then(({ prefetchOutputRoute }) =>
			prefetchOutputRoute(context.queryClient, params.outputId),
		),
	component: OutputDetailPage,
	pendingComponent: OutputDetailPending,
});

import { createFileRoute } from "@tanstack/react-router";
import { ListPending } from "@/routes/-pending";
import { OutputsPage } from "@/components/outputs-page";

export const Route = createFileRoute("/_session/_tenant/outputs")({
	loader: ({ context }) =>
		import("@/lib/workspace-route-loaders").then(({ prefetchOutputsRoute }) =>
			prefetchOutputsRoute(context.queryClient),
		),
	component: OutputsPage,
	pendingComponent: ListPending,
});

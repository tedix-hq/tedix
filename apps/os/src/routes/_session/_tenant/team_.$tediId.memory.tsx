import { createFileRoute } from "@tanstack/react-router";
import { MemoryExplorer } from "@/components/memory-explorer";

export const Route = createFileRoute("/_session/_tenant/team_/$tediId/memory")({
	loader: ({ context, params }) =>
		import("@/lib/tedi-route-loaders").then(({ prefetchTediMemoryRoute }) =>
			prefetchTediMemoryRoute(context.queryClient, params.tediId),
		),
	component: MemoryRoute,
});

function MemoryRoute() {
	return <MemoryExplorer tediId={Route.useParams().tediId} />;
}

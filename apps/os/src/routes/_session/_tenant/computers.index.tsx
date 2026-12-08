import { createFileRoute } from "@tanstack/react-router";
import { ComputersPage } from "@/components/computers-page";
import { prefetchComputersRoute } from "@/lib/os-route-loaders";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/computers/")({
	loader: ({ context }) => prefetchComputersRoute(context.queryClient),
	component: ComputersPage,
	pendingComponent: ListPending,
});

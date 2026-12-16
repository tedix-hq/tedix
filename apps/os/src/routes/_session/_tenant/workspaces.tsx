import { createFileRoute } from "@tanstack/react-router";
import { ListPending } from "@/routes/-pending";
import { WorkspaceLibraryPage } from "@/components/workspace-library-page";

export const Route = createFileRoute("/_session/_tenant/workspaces")({
	// `?view=archived` opens the Archived list; anything else is the active one.
	validateSearch: (search: Record<string, unknown>): { view?: "archived" } =>
		search.view === "archived" ? { view: "archived" } : {},
	// Warm the query on link intent. The page owns loading and retry on entry.
	loader: ({ context, preload }) =>
		preload
			? import("@/lib/workspace-route-loaders").then(
					({ prefetchWorkspacesRoute }) =>
						prefetchWorkspacesRoute(context.queryClient),
				)
			: undefined,
	component: WorkspacesRoute,
	pendingComponent: ListPending,
});

function WorkspacesRoute() {
	const { view } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<WorkspaceLibraryPage
			view={view ?? "active"}
			onViewChange={(next) =>
				void navigate({
					search: { view: next === "archived" ? next : undefined },
				})
			}
		/>
	);
}

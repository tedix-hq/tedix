import { createFileRoute } from "@tanstack/react-router";
import { AdminWorkspacesPage } from "@/components/admin-workspaces-page";

export const Route = createFileRoute("/_session/_tenant/admin/workspaces")({
	component: AdminWorkspacesPage,
});

import { createFileRoute } from "@tanstack/react-router";
import { AdminRuntimeProfilesPage } from "@/components/admin-runtime-profiles-page";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute(
	"/_session/_tenant/admin/runtime-profiles",
)({
	component: AdminRuntimeProfilesPage,
	pendingComponent: ListPending,
});

import { createFileRoute } from "@tanstack/react-router";
import { AdminPolicyPacksPage } from "@/components/admin-policy-packs-page";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/admin/policy-packs")({
	component: AdminPolicyPacksPage,
	pendingComponent: ListPending,
});

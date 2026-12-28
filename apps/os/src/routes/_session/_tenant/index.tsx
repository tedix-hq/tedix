import { createFileRoute } from "@tanstack/react-router";
import { firstDecisionPageOptions } from "@/lib/query-options/work-operations";
import { workAppsQueryOptions } from "@/lib/query-options/workspace-apps";
import { OsHome } from "@/components/os-home";

export const Route = createFileRoute("/_session/_tenant/")({
	loader: ({ context }) => {
		void context.queryClient.prefetchQuery(firstDecisionPageOptions());
		void context.queryClient.prefetchQuery(workAppsQueryOptions());
	},
	component: OsHome,
});

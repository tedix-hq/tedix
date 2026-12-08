import { createFileRoute } from "@tanstack/react-router";
import { AGENT_USAGE_ENTRY } from "@tedix/api-contract/schemas/billing";
import { Page } from "@/components/kumo/page";
import { UsageBudgets } from "@/components/usage-budgets";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { DetailPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/usage")({
	component: UsageRoute,
	pendingComponent: DetailPending,
});

function UsageRoute() {
	return (
		<Page width="xl">
			<WorkspaceAppRenderer
				manifest={{
					entry: AGENT_USAGE_ENTRY,
					capabilities: [],
					config: { period: "7d" },
				}}
			/>
			<UsageBudgets />
		</Page>
	);
}

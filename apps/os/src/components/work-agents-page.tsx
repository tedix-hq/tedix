import { LoadError } from "@/components/kumo/alert";
import { PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { AgentSessionsBoard } from "@/components/agent-sessions-board";
import { ListSkeleton } from "@/components/list-skeleton";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function AgentsApp(props: Parameters<typeof AgentSessionsBoard>[0]) {
	const context = useOsOperationalContext();
	if (context.data?.panelAccess?.agentSessions === true) {
		return <AgentSessionsBoard {...props} />;
	}
	return (
		<PageShell width="xl" data-workspace-app-entry="agents" title="Sessions">
			{context.isError ? (
				<LoadError
					title="Agent session access could not be checked"
					error={context.error}
					onRetry={() => context.refetch()}
					retrying={context.isFetching}
				/>
			) : context.isPending ? (
				<ListSkeleton rows={3} rowClassName="h-10" />
			) : (
				<Text tone="secondary">
					Agent sessions are unavailable for this account.
				</Text>
			)}
		</PageShell>
	);
}

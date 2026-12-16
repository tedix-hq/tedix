import { PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { AgentSessionsBoard } from "@/components/agent-sessions-board";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function AgentsApp(props: Parameters<typeof AgentSessionsBoard>[0]) {
	const context = useOsOperationalContext();
	if (context.data?.panelAccess?.agentSessions === true) {
		return <AgentSessionsBoard {...props} />;
	}
	return (
		<PageShell width="xl" data-workspace-app-entry="agents" title="Sessions">
			<Text tone="secondary">
				{context.isPending
					? "Checking access…"
					: "Agent sessions are unavailable for this account."}
			</Text>
		</PageShell>
	);
}

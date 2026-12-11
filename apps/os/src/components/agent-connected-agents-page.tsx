import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { SettingsSection } from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { SETTINGS_PAGES } from "@/lib/os-settings-pages";

/**
 * Connected agents as a verified agent session sees it: the same Agent status
 * controls, listing only the organization's verification fixtures.
 */
export function AgentConnectedAgentsPage({
	organizationId,
}: {
	organizationId: string;
}) {
	const page = SETTINGS_PAGES["connected-agents"];
	return (
		<PageShell
			title={page.label}
			description={page.description}
			announceDescription
		>
			<SettingsSection>
				<Text as="p" tone="secondary">
					You are signed in as an agent. Only the organization's test agents are
					listed here, so a check cannot change a real agent.
				</Text>
				<WorkspaceAppRenderer
					manifest={{
						entry: "tedix:app/agent-identity-status",
						capabilities: [],
						config: { organizationId },
					}}
				/>
			</SettingsSection>
		</PageShell>
	);
}

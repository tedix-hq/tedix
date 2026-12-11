import { createFileRoute, redirect } from "@tanstack/react-router";
import { useContext } from "react";
import { AgentConnectedAgentsPage } from "@/components/agent-connected-agents-page";
import { SettingsPage } from "@/components/settings-page";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { desktopShell } from "@/lib/desktop-shell";
import {
	isDeviceSettingsPage,
	isSettingsPageId,
} from "@/lib/os-settings-pages";

export const Route = createFileRoute(
	"/_session/_tenant/account/settings_/$section",
)({
	beforeLoad: ({ params: { section } }) => {
		if (
			!isSettingsPageId(section) ||
			section === "preferences" ||
			(isDeviceSettingsPage(section) && !desktopShell())
		)
			throw redirect({ to: "/account/settings", replace: true });
		return { section };
	},
	component: SettingsSectionPage,
});

function SettingsSectionPage() {
	const { section } = Route.useRouteContext();
	const identity = useContext(OsIdentityContext);
	// An agent session opens only Connected agents, through the OS Worker.
	if (
		section === "connected-agents" &&
		identity?.agentSession &&
		identity.agentOrganizationId
	)
		return (
			<AgentConnectedAgentsPage organizationId={identity.agentOrganizationId} />
		);
	return <SettingsPage section={section} />;
}

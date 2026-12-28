import {
	DesktopAppHero,
	MacDownloadHero,
	TerminalSteps,
} from "@/components/agent-install-sections";
import { PageShell } from "@/components/kumo/page-shell";
import { computer, thisComputer } from "@/lib/this-computer";

export function AgentInstallPage() {
	const kind = thisComputer();
	return (
		<PageShell
			width="lg"
			divided
			title="Set up this computer"
			description={
				kind === "other"
					? "Connect Tedix to your coding tools from a terminal."
					: `Choose which apps Tedix can use on your ${computer} to do work for your team.`
			}
		>
			{kind === "other" ? (
				<TerminalSteps />
			) : kind === "desktop-app" ? (
				<DesktopAppHero />
			) : (
				<MacDownloadHero />
			)}
		</PageShell>
	);
}

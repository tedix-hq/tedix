import {
	DesktopAppHero,
	MacDownloadHero,
	TerminalSteps,
} from "@/components/agent-install-sections";
import { PageShell } from "@/components/kumo/page-shell";
import { thisComputer } from "@/lib/this-computer";

export function AgentInstallPage() {
	const computer = thisComputer();
	return (
		<PageShell
			width="lg"
			divided
			title="Set up this computer"
			description={
				computer === "other"
					? "Connect Tedix to your coding tools from a terminal."
					: "Choose which apps Tedix can use on your Mac to do work for your team."
			}
		>
			{computer === "other" ? (
				<TerminalSteps />
			) : computer === "desktop-app" ? (
				<DesktopAppHero />
			) : (
				<MacDownloadHero />
			)}
		</PageShell>
	);
}

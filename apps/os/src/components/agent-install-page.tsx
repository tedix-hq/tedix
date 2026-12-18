import { ArrowSquareOut, Desktop, DownloadSimple } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	DESKTOP_SETUP_LINK,
	latestMacDownload,
	type MacDownload,
	thisComputer,
} from "@/lib/this-computer";
import { LoadError } from "@/components/kumo/alert";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Badge } from "@/components/kumo/badge";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { TEDIX_CLI_INSTALL_URL, tedixDocsUrl } from "@/lib/public-links-config";

const CLI_INSTALL = `curl -fsSL ${TEDIX_CLI_INSTALL_URL} | sh`;
const CODEX_MARKETPLACE = "codex plugin marketplace add tedix-hq/tedix-plugins";
const CODEX_PLUGIN = "codex plugin add tedix@tedix-plugins";
const CODEX_LOGIN =
	"codex mcp login tedix --scopes mcp:work.read,mcp:skills.read,mcp:content.read,connections.execute";
const CLAUDE_MARKETPLACE =
	"claude plugin marketplace add tedix-hq/tedix-plugins";
const CLAUDE_PLUGIN = "claude plugin install tedix@tedix-plugins --scope user";

function Step({
	number,
	title,
	children,
	command,
}: {
	number: number;
	title: string;
	children: ReactNode;
	command?: string;
}) {
	return (
		<div className="grid min-w-0 gap-2 border-t border-kumo-line py-4 first:border-t-0 first:pt-0 last:pb-0">
			<div className="flex items-center gap-2">
				<Badge variant="outline">{number}</Badge>
				<Text role="label" className="font-medium">
					{title}
				</Text>
			</div>
			<Text role="label" tone="secondary">
				{children}
			</Text>
			{command ? (
				<ClipboardText
					className="max-w-full"
					size="sm"
					text={command}
					textToCopy={command}
					tooltip={{ text: "Copy command" }}
				/>
			) : null}
		</div>
	);
}

function GuideLink({ href, children }: { href: string; children: ReactNode }) {
	return (
		<Link
			className="inline-flex min-h-11 items-center gap-1"
			href={href}
			rel="noreferrer"
			target="_blank"
		>
			{children} <ArrowSquareOut size={13} aria-hidden="true" />
		</Link>
	);
}

function TerminalSteps() {
	return (
		<>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Install from a terminal</SectionTitle>
						<SectionDescription>
							Install once on macOS or Linux, then choose your organization in
							the browser sign-in.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<div className="min-w-0">
					<Step number={1} title="Install" command={CLI_INSTALL}>
						The installer verifies the release checksum and adds Tedix to your
						PATH. Open a new terminal after it finishes.
					</Step>
					<Step number={2} title="Sign in" command="tedix login">
						Select the organization this terminal should use and approve its
						requested access in the browser.
					</Step>
					<Step number={3} title="Verify" command="tedix auth status">
						Confirm the workspace, credential source, and gateway, then use
						<code> -w &lt;workspace&gt;</code> for a task-specific target.
					</Step>
					<Step
						number={4}
						title="Set up coding agents"
						command="tedix setup agents"
					>
						The CLI detects Codex and Claude Code, asks before installing the
						Tedix plugin, and verifies the result. Skills and opt-in hooks come
						with the plugin; complete each host's login and hook review below.
					</Step>
					<Step
						number={5}
						title="Check or update"
						command="tedix setup agents --status"
					>
						See plugin, marketplace, and connection steps separately. Run
						<code> tedix setup agents --update --dry-run</code> to preview a
						plugin refresh, then <code>tedix setup agents --update</code> to
						apply it. Local marketplaces keep their current source.
					</Step>
					<p className="pt-4 text-kumo-subtle type-tedix-label">
						<GuideLink href={tedixDocsUrl("/cli")}>
							CLI installation guide
						</GuideLink>
					</p>
				</div>
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Coding agents</SectionTitle>
						<SectionDescription>
							Use <code>tedix setup agents</code> above for guided local setup,
							or choose your coding tool below to install and connect the
							plugin.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<div className="grid min-w-0 gap-6 lg:grid-cols-2">
					<section className="grid min-w-0 content-start gap-3">
						<header className="space-y-1">
							<h3 className="font-semibold text-kumo-strong type-tedix-body">
								Codex and ChatGPT Work
							</h3>
							<SectionDescription>
								Add the Tedix repository marketplace, then enable its plugin.
							</SectionDescription>
						</header>
						<div className="min-w-0">
							<Step
								number={1}
								title="Install in Codex"
								command={CODEX_MARKETPLACE}
							>
								Adds the public Tedix plugin repository as a plugin marketplace.
							</Step>
							<Step number={2} title="Enable the plugin" command={CODEX_PLUGIN}>
								In ChatGPT Work, choose the Tedix marketplace in the Plugins
								Directory, enable the plugin, and start a new Work chat.
							</Step>
							<Step number={3} title="Connect to Tedix" command={CODEX_LOGIN}>
								If <code>codex features list</code> shows{" "}
								<code>mcp_2026_07_28</code> disabled, first run{" "}
								<code>codex features enable mcp_2026_07_28</code> and restart
								Codex. Review the organization, Tedix read access, and
								permission to use connected accounts. In ChatGPT Work, follow
								the connection prompt.
							</Step>
							<Step number={4} title="Verify" command="codex mcp list">
								Start a new chat and ask tedix-connect to read an existing Work
								Item. A green plugin switch proves enablement; the host still
								needs OAuth, hook review, and a successful read.
							</Step>
							<p className="pt-4 text-kumo-subtle type-tedix-label">
								<GuideLink href="https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/chatgpt-codex.md">
									Codex and ChatGPT Work guide
								</GuideLink>
							</p>
						</div>
					</section>

					<section className="grid min-w-0 content-start gap-3">
						<header className="space-y-1">
							<h3 className="font-semibold text-kumo-strong type-tedix-body">
								Claude Code
							</h3>
							<SectionDescription>
								Install the plugin and sign in to Tedix.
							</SectionDescription>
						</header>
						<div className="min-w-0">
							<Step
								number={1}
								title="Add the marketplace"
								command={CLAUDE_MARKETPLACE}
							>
								Adds the public Tedix plugin repository as a plugin marketplace.
							</Step>
							<Step
								number={2}
								title="Install the plugin"
								command={CLAUDE_PLUGIN}
							>
								Run <code>claude plugin list</code> to confirm it loaded.
							</Step>
							<Step number={3} title="Connect to Tedix">
								Open <code>/mcp</code>, select Tedix, and complete the browser
								consent for the intended organization and read scopes.
							</Step>
							<Step number={4} title="Verify">
								Start a new session and ask <code>/tedix:tedix-connect</code>{" "}
								for one read-only Work Item call.
							</Step>
							<p className="pt-4 text-kumo-subtle type-tedix-label">
								<GuideLink href="https://github.com/tedix-hq/tedix/blob/main/plugins/tedix/docs/claude-code.md">
									Claude Code guide
								</GuideLink>
							</p>
						</div>
					</section>
					<section className="grid min-w-0 content-start gap-3">
						<header className="space-y-1">
							<h3 className="font-semibold text-kumo-strong type-tedix-body">
								Devin CLI
							</h3>
							<SectionDescription>
								Connect Devin to your Tedix workspace.
							</SectionDescription>
						</header>
						<div className="min-w-0">
							<Step
								number={1}
								title="Sign in to Devin"
								command="devin auth login"
							>
								Complete the browser login yourself.
							</Step>
							<Step
								number={2}
								title="Set up Tedix"
								command="tedix setup agents --devin --yes"
							>
								Merges hooks and the MCP connection. Disables Claude config
								imports in Devin to avoid duplicate hooks.
							</Step>
							<Step
								number={3}
								title="Connect to Tedix"
								command="devin mcp login tedix"
							>
								Review your organization and scopes in the browser.
							</Step>
							<Step number={4} title="Verify">
								Start Devin and ask for one read-only Tedix profile and
								organization check.
							</Step>
							<GuideLink href={tedixDocsUrl("/cli/#devin-cli")}>
								Devin setup guide
							</GuideLink>
						</div>
					</section>
				</div>
			</PageSection>

			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Optional session hook</SectionTitle>
						<SectionDescription>
							The same bundled hook can show CLI identity and one Work Item at
							session start. It stays silent until you opt in locally.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<div className="min-w-0">
					<Step number={1} title="Review and trust">
						Open <code>/hooks</code> in Codex or Claude Code and inspect the
						bundled SessionStart command before enabling it. A web plugin
						install cannot place or approve a local hook.
					</Step>
					<Step
						number={2}
						title="Opt in"
						command="export TEDIX_PLUGIN_PREFLIGHT=1"
					>
						Set this in the terminal before starting the agent. Optionally set
						<code> TEDIX_WORKSPACE</code> and <code>TEDIX_WORK_ITEM_ID</code>{" "}
						for one read-only context summary.
					</Step>
				</div>
			</PageSection>
		</>
	);
}

/** The one action for this person's computer, with what it does below it. */
function SetupHero({
	title,
	lead,
	children,
}: {
	title: string;
	lead: string;
	children: ReactNode;
}) {
	return (
		<PageSection>
			<SectionHeader className="flex-nowrap gap-3">
				<IconFrame>
					<Desktop size={20} aria-hidden="true" />
				</IconFrame>
				<SectionHeading>
					<SectionTitle>{title}</SectionTitle>
					<SectionDescription>{lead}</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{children}
		</PageSection>
	);
}

function MacDownloadHero() {
	const [download, setDownload] = useState<MacDownload | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [failed, setFailed] = useState(false);
	const [started, setStarted] = useState(false);
	useEffect(() => {
		let current = true;
		setFailed(false);
		latestMacDownload().then(
			(found) => current && setDownload(found),
			() => current && setFailed(true),
		);
		return () => {
			current = false;
		};
	}, [attempt]);
	const start = () => setStarted(true);
	return (
		<SetupHero
			title="Get the Tedix app for Mac"
			lead="Download and open Tedix to set up this Mac."
		>
			<div className="flex flex-wrap items-center gap-2">
				{failed ? (
					<LoadError
						className="w-full"
						title="Could not find the Mac download"
						help="Check your connection and try again."
						onRetry={() => setAttempt((count) => count + 1)}
					/>
				) : download === null ? (
					<Skeleton className="h-11 w-64 max-w-full" aria-hidden="true" />
				) : download.forThisMac ? (
					<Button
						onClick={start}
						render={<a href={download.forThisMac} />}
						size="lg"
					>
						<DownloadSimple size={18} aria-hidden="true" />
						Download the Tedix app for Mac
					</Button>
				) : (
					<>
						<Button
							onClick={start}
							render={<a href={download.appleSilicon} />}
							size="lg"
						>
							<DownloadSimple size={18} aria-hidden="true" />
							Download for Apple silicon
						</Button>
						<Button
							onClick={start}
							render={<a href={download.intel} />}
							size="lg"
							variant="outline"
						>
							Download for Intel
						</Button>
					</>
				)}
			</div>
			{!failed && (
				<Text as="p" role="label" tone="secondary" aria-live="polite">
					{started
						? "Open the downloaded file, drag Tedix to Applications, then open Tedix and sign in."
						: download === null
							? "Finding the latest version…"
							: download.forThisMac
								? `Version ${download.version}.`
								: `Version ${download.version}. To check your chip, open the Apple menu and choose About This Mac.`}
				</Text>
			)}
		</SetupHero>
	);
}

function DesktopAppHero() {
	return (
		<SetupHero
			title="Tedix Desktop"
			lead="See which apps are connected and what still needs your attention."
		>
			<div>
				<Button render={<a href={DESKTOP_SETUP_LINK} />} size="lg">
					Open setup checklist
				</Button>
			</div>
		</SetupHero>
	);
}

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
					: "Use Tedix Desktop to connect apps and run tasks on your Mac."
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

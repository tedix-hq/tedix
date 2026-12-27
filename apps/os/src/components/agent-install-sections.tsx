import { ArrowSquareOut } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { TEDIX_CLI_INSTALL_URL, tedixDocsUrl } from "@/lib/public-links-config";

export { DesktopAppHero, MacDownloadHero } from "./agent-install-heroes";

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

export function TerminalSteps() {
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
						Check which organization and workspace this terminal uses. Add
						<code> -w &lt;workspace&gt;</code> to a command to use another
						workspace for one task.
					</Step>
					<Step
						number={4}
						title="Set up coding agents"
						command="tedix setup agents"
					>
						The CLI detects Codex and Claude Code, asks before installing the
						Tedix plugin, and checks the result. Skills and optional hooks come
						with the plugin. Finish sign-in and review the hooks for each tool
						below.
					</Step>
					<Step
						number={5}
						title="Check or update"
						command="tedix setup agents --status"
					>
						Shows which setup steps are done for each tool. Run
						<code> tedix setup agents --update --dry-run</code> to preview a
						plugin refresh, then <code>tedix setup agents --update</code> to
						apply it. A marketplace you added from a local folder is left as it
						is.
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
								Add the Tedix plugin source, then turn on the plugin.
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
								Codex. In the browser, check the organization and what Codex may
								read and use, then approve. In ChatGPT Work, follow the prompt
								to connect.
							</Step>
							<Step number={4} title="Verify" command="codex mcp list">
								Start a new chat and ask tedix-connect to read an existing task.
								A green plugin switch only shows the plugin is on. You are set
								up once you have signed in, reviewed the hooks and seen one task
								read successfully.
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
								Open <code>/mcp</code>, select Tedix, and approve access in the
								browser. Check that it names the organization you want.
							</Step>
							<Step number={4} title="Verify">
								Start a new session and ask <code>/tedix:tedix-connect</code> to
								read one task.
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
								Adds the Tedix hooks and connection to Devin. It also stops
								Devin from importing Claude settings, so hooks do not run twice.
							</Step>
							<Step
								number={3}
								title="Connect to Tedix"
								command="devin mcp login tedix"
							>
								In the browser, check the organization and what Devin may do,
								then approve.
							</Step>
							<Step number={4} title="Verify">
								Start Devin and ask it to show your Tedix profile and
								organization.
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
						<SectionTitle>Optional: show your task at the start</SectionTitle>
						<SectionDescription>
							A hook that comes with the plugin can show who you are signed in
							as and one task when a session starts. It does nothing until you
							turn it on.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<div className="min-w-0">
					<Step number={1} title="Review the hook">
						Open <code>/hooks</code> in Codex or Claude Code and read the
						SessionStart command before you allow it. A plugin installed from
						the web cannot add or approve a hook on your computer.
					</Step>
					<Step
						number={2}
						title="Turn it on"
						command="export TEDIX_PLUGIN_PREFLIGHT=1"
					>
						Set this in the terminal before starting the agent. Optionally set
						<code> TEDIX_WORKSPACE</code> and <code>TEDIX_WORK_ITEM_ID</code> to
						show a summary of one task.
					</Step>
				</div>
			</PageSection>
		</>
	);
}

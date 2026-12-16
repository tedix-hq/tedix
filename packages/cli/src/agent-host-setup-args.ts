export type AgentHost = "codex" | "claude";

export const HOSTS: readonly AgentHost[] = ["codex", "claude"];

export function agentHostSetupUsage(): string {
	return `Install Tedix for coding agents

Usage:
  tedix setup agents                 Detect Codex and Claude Code, then ask to install
  tedix setup agents --codex         Set up Codex only
  tedix setup agents --claude        Set up Claude Code only
  tedix setup agents --devin --yes   Merge Devin hooks and MCP config (no login)
  tedix setup agents --opencode --yes Add the Tedix plugin to OpenCode (no login)
  tedix setup agents --t3 --yes Add the Tedix MCP server to the T3 settings
  tedix setup agents --antigravity --yes Add Tedix MCP and hooks to Antigravity (no login)
  tedix setup agents --cursor --yes  Add the Tedix MCP server and hooks to Cursor (no login)
  tedix setup agents --all --yes     Require both hosts; skip Tedix's prompt
  tedix setup agents --status        Report installed, login, hook, and read steps
  tedix setup agents --status --json Print the same facts as JSON, Devin and OpenCode included
  tedix setup agents --codex --verify Verify a read inside Codex (no model call)
  tedix setup agents --claude --verify Verify a read inside Claude (uses its model)
  tedix setup agents --devin --verify Read the profile with Devin's Tedix sign-in
  tedix setup agents --opencode --verify Read the profile with OpenCode's Tedix sign-in
  tedix setup agents --cursor --verify  Read the profile inside a Cursor agent turn
  tedix setup agents --antigravity --verify Read the profile inside an Antigravity agent turn
  tedix setup agents --t3 --verify   Check that Tedix is enabled and an agent is ready
  tedix setup agents --update        Preview and refresh installed host plugins
  tedix setup agents --dry-run       Show planned host commands without installing
  tedix setup agents --sign-ins --json Print this Mac's Tedix sign-ins per agent
                                     (--files-only skips the Keychain)
  tedix setup agents --remove --codex Remove Tedix from one agent (also --claude,
                                     --cursor, --antigravity, --devin, --opencode, --t3) so it can be connected fresh

The host plugin bundles Tedix skills and a remote MCP connection. The copy the
Tedix Mac app installs also adds lifecycle hooks that run "tedix hooks <name>"
at session start, prompt submit, tool use, stop and session end; the published
plugin this command installs has no hooks. Each hook exits silently when the tedix CLI is missing
and does nothing until you opt in: a repository binding or
TEDIX_PLUGIN_PREFLIGHT=1 for context reads, enable-decision-capture for turn
recording, ~/.tedix/agent-status.json for status reports. To turn the hooks
off entirely, disable or uninstall the Tedix plugin in the host.
Installation does not authorize MCP access or trust Codex hooks; Codex runs a
hook only after you trust it in /hooks. Review each host's OAuth consent and
hook definition separately.
`;
}

export function parseAgentHostSetupArgs(args: string[]): {
	dryRun: boolean;
	hosts: AgentHost[];
	status: boolean;
	update: boolean;
	yes: boolean;
} {
	let dryRun = false;
	let status = false;
	let update = false;
	let yes = false;
	const hosts: AgentHost[] = [];
	for (const arg of args) {
		if (arg === "--codex" && !hosts.includes("codex")) hosts.push("codex");
		else if (arg === "--claude" && !hosts.includes("claude"))
			hosts.push("claude");
		else if (arg === "--all" && hosts.length === 0) hosts.push(...HOSTS);
		else if (arg === "--yes" && !yes) yes = true;
		else if (arg === "--dry-run" && !dryRun) dryRun = true;
		else if (arg === "--status" && !status && !update) status = true;
		else if (arg === "--update" && !update && !status) update = true;
		else throw new Error(`Unknown or duplicate agent setup option: ${arg}`);
	}
	return { dryRun, hosts, status, update, yes };
}

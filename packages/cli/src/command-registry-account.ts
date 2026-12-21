import { attentionUsage } from "./attention-input";
import { capabilitiesUsage } from "./capabilities";
import { memoryUsage } from "./memory";
import { machinesUsage } from "./machines";
import { membersUsage } from "./members";
import { providersUsage } from "./providers";
import { rulesUsage } from "./rules";
import { providerEventsUsage } from "./provider-events";
import { rolesUsage } from "./roles";
import { decideUsage } from "./decide";
import { agentContextUsage } from "./agent-context-command";
import { hooksUsage } from "./hooks/command";
import { learnUsage } from "./learn-command";
import { hostAgentUsage } from "./supervise-command";
import { localInstallationUsage } from "./local-installation";
import { captureCheckUsage } from "./capture-check-usage";
import { authUsage, chatUsage, loginUsage } from "./usage";
import type { TopLevelCommandSpec } from "./command-registry";

const HUMAN_JSON = ["human", "json"] as const;

export const ACCOUNT_COMMANDS: readonly TopLevelCommandSpec[] = [
	{
		name: "doctor",
		surface: "mixed",
		summary:
			"Check sign-in, workspace, runner policy, local tools and CLI version",
		mutability: "read",
		output: HUMAN_JSON,
		help: () =>
			"Usage: tedix doctor [-w <workspace>] [--organization <org>] [--json]\nReports runner setup problems without logging in or making changes.",
	},
	{
		name: "deck",
		argHint: "<list|show|decide|decided|snooze>",
		surface: "gateway-direct",
		summary: "Read, answer and review your Decisions",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: attentionUsage,
	},
	{
		name: "decide",
		argHint: "<decision-json|outcome|list>",
		surface: "gateway-direct",
		summary: "Record a decision this agent made on its own",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: decideUsage,
	},
	{
		name: "events",
		argHint: "<list|show|disable|reconcile|webhook>",
		surface: "gateway-direct",
		summary: "Manage provider event subscriptions and your event webhook",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: providerEventsUsage,
	},
	{
		name: "roles",
		argHint: "<list|copy|apply>",
		surface: "gateway-direct",
		summary: "List, copy and apply organization role templates",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: rolesUsage,
	},
	{
		name: "capabilities",
		argHint: "<coverage|unmapped|tree>",
		surface: "gateway-direct",
		summary: "Read the organization's capability map and linked entities",
		mutability: "read",
		output: HUMAN_JSON,
		help: capabilitiesUsage,
	},
	{
		name: "memory",
		argHint: "<domains|health|revisions|expertise|similar|export|import>",
		surface: "gateway-direct",
		summary: "Inspect memory and transfer portable revision history",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: memoryUsage,
	},
	{
		name: "machines",
		argHint: "<list|calls|call>",
		surface: "gateway-direct",
		summary:
			"List this organization's machines and read the tool calls queued for them",
		mutability: "read",
		output: HUMAN_JSON,
		help: machinesUsage,
	},
	{
		name: "providers",
		argHint: "<list|test>",
		surface: "gateway-direct",
		summary: "List the organization's providers and test an own key or gateway",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: providersUsage,
	},
	{
		name: "members",
		argHint: "<list|get|roles|scopes|permissions>",
		surface: "gateway-direct",
		summary:
			"List organization members, roles, grantable permissions and MCP scopes",
		mutability: "read",
		output: HUMAN_JSON,
		help: membersUsage,
	},
	{
		name: "rules",
		argHint: "<list|get>",
		surface: "gateway-direct",
		summary: "List and read team rules and your personal rules",
		mutability: "read",
		output: HUMAN_JSON,
		help: rulesUsage,
	},
	{
		name: "feed",
		argHint: "[for-you]",
		surface: "gateway-direct",
		summary: "Read your ranked Activity",
		mutability: "read",
		output: HUMAN_JSON,
		help: attentionUsage,
	},
	{
		name: "setup",
		surface: "local",
		summary: "Set up a local installation or coding agent hosts",
		mutability: "write",
		output: HUMAN_JSON,
		help: () => `${localInstallationUsage()}\n${agentContextUsage}`,
	},
	{
		name: "dev",
		argHint: "[--inference --account-id <id>]",
		surface: "local",
		summary: "Run a checkout or resume the saved local installation",
		mutability: "write",
		output: ["human"],
		help: localInstallationUsage,
	},
	{
		name: "hooks",
		argHint:
			"<situational-recall|session-start|prompt-context|capture-stop|capture-reply|await-input|status>",
		surface: "mixed",
		summary: "Run a Tedix plugin hook for Claude Code or Codex",
		mutability: "mixed",
		output: ["json"],
		help: () => hooksUsage,
	},
	{
		name: "host-agent",
		aliases: ["supervise"],
		argHint:
			"[--once|install|uninstall|logs [--app] [--follow]|activity [--json]]",
		surface: "mixed",
		summary: "Run the host agent or check runner activity",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: () => hostAgentUsage,
	},
	{
		name: "learn",
		argHint:
			"onboard|import-sessions|analyze-sessions|context|review [--dry-run]",
		surface: "mixed",
		summary: "Teach Tedix from your past local agent sessions",
		mutability: "write",
		output: HUMAN_JSON,
		help: () => learnUsage,
	},
	{
		name: "capture",
		argHint: "check [days] [--limit <chats>]",
		surface: "mixed",
		summary: "Compare local chats with stored capture events",
		mutability: "read",
		output: HUMAN_JSON,
		help: captureCheckUsage,
	},
	{
		name: "chat",
		aliases: ["start", "ask"],
		argHint: "[message]",
		surface: "home",
		summary: "Open Home or send one durable Home turn",
		mutability: "write",
		output: HUMAN_JSON,
		help: chatUsage,
	},
	{
		name: "login",
		argHint: "[org]",
		surface: "local",
		summary: "Sign in and save a workspace login",
		mutability: "write",
		output: ["human"],
		help: loginUsage,
	},
	{
		name: "logout",
		surface: "local",
		summary: "Remove one or all saved workspace logins",
		mutability: "write",
		output: ["human"],
	},
	{
		name: "auth",
		argHint: "status",
		surface: "local",
		summary: "Inspect the selected auth source and target",
		mutability: "read",
		output: HUMAN_JSON,
		help: authUsage,
	},
];

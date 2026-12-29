import { appsUsage } from "./apps-stats";
import { flowUsage } from "./flow";
import { skillUsage } from "./skill-usage";
import { storageUsage } from "./host-usage";
import { observerUsage } from "./repository-observer";
import { openUsage } from "./open";
import { completionUsage, threadsUsage, updateUsage } from "./usage";
import { workflowUsage } from "./workflow";
import { factoryUsage } from "./factory";
import { auditUsage } from "./audit";
import { residencyUsage } from "./residency";
import { growthUsage } from "./growth";
import { connectionsUsage } from "./connections";
import { outputUsage } from "./output";
import { harnessUsage } from "./harness";
import { orgUsageHelp } from "./org-usage";
import { modelsHelp } from "./models";
import { poppyUsage } from "./poppy";
import type { TopLevelCommandSpec } from "./command-registry";

const HUMAN_JSON = ["human", "json"] as const;

export const WORK_COMMANDS: readonly TopLevelCommandSpec[] = [
	{
		name: "flow",
		argHint: "<verb>",
		surface: "gateway-recipe",
		summary: "Run a one-off multi-step plan against the MCP Gateway",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: flowUsage,
	},
	{
		name: "skill",
		argHint: "<verb>",
		surface: "gateway-recipe",
		summary: "List, inspect, or run organization skills",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: skillUsage,
	},
	{
		name: "factory",
		argHint: "<verb>",
		surface: "gateway-recipe",
		summary: "Build a factory from a goal and check that it delivers",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: factoryUsage,
	},
	{
		name: "audit",
		argHint: "<search|export|changes|change|activity>",
		surface: "gateway-recipe",
		summary:
			"Search and export audit events, inspect change records, and review agent activity",
		mutability: "read",
		output: HUMAN_JSON,
		help: auditUsage,
	},
	{
		name: "residency",
		argHint: "<show|providers>",
		surface: "gateway-recipe",
		summary: "Read model data residency settings and list providers",
		mutability: "read",
		output: HUMAN_JSON,
		help: residencyUsage,
	},
	{
		name: "harness",
		argHint: "<traces|evals|versions|active|compare|promote>",
		surface: "gateway-recipe",
		summary:
			"List a tedi's traces and evals, or list, compare and promote versions",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: harnessUsage,
	},
	{
		name: "connections",
		argHint: "<list|accounts>",
		surface: "gateway-recipe",
		summary: "List personal connections or organization account access",
		mutability: "read",
		output: HUMAN_JSON,
		help: connectionsUsage,
	},
	{
		name: "output",
		argHint: "list|show",
		surface: "gateway-recipe",
		summary: "List workspace Outputs or print a saved revision",
		mutability: "read",
		output: HUMAN_JSON,
		help: outputUsage,
		verbs: () => ["list", "show"],
	},
	{
		name: "growth",
		argHint: "<list|latest|record>",
		surface: "gateway-recipe",
		summary: "List, show and record a tedi's growth snapshots",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: growthUsage,
	},
	{
		name: "apps",
		argHint: "stats <app>",
		surface: "gateway-recipe",
		summary: "Show calls and errors per tool for an app",
		mutability: "read",
		output: HUMAN_JSON,
		help: appsUsage,
	},
	{
		name: "models",
		argHint: "list",
		surface: "gateway-recipe",
		summary: "List the chat models your organization offers",
		mutability: "read",
		output: HUMAN_JSON,
		help: modelsHelp,
	},
	{
		name: "usage",
		argHint: "[summary|cost|ledger|daily|agents|codemode]",
		surface: "gateway-recipe",
		summary: "Show organization usage, cost, billing ledger and agent usage",
		mutability: "read",
		output: HUMAN_JSON,
		help: orgUsageHelp,
	},
	{
		name: "observer",
		argHint: "<verb>",
		surface: "gateway-recipe",
		summary: "Show pending repository observations and send a repair",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: observerUsage,
	},
	{
		name: "workflow",
		argHint: "<verb>",
		surface: "gateway-recipe",
		summary: "Inspect the execution engine behind automations and skill runs",
		mutability: "read",
		output: HUMAN_JSON,
		help: workflowUsage,
	},
	{
		name: "storage",
		argHint: "[clean [--dry-run] [--cache-only]]",
		surface: "local",
		summary: "Show what Tedix uses on disk, or reclaim it now",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: () => storageUsage,
	},
	{
		name: "status",
		surface: "home",
		summary: "Show active runs, approvals, and delegations",
		mutability: "read",
		output: HUMAN_JSON,
	},
	{
		name: "control-mac",
		argHint: "<task> [--json] | session",
		surface: "local",
		summary: "Request a task in Control Mac on this desktop",
		mutability: "write",
		output: HUMAN_JSON,
	},
	{
		name: "open",
		argHint: "[work|run] <id> [--print]",
		surface: "local",
		summary: "Open a Work Item or run in the Tedix app or your browser",
		mutability: "read",
		output: ["human"],
		help: openUsage,
	},
	{
		name: "orgs",
		surface: "gateway-recipe",
		summary: "List organizations for the current login",
		mutability: "read",
		output: HUMAN_JSON,
	},
	{
		name: "threads",
		argHint: "[list|show|rm|rename]",
		surface: "local",
		summary: "List, show, rename or remove saved conversation threads",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: threadsUsage,
	},
	{
		name: "workspaces",
		surface: "local",
		summary: "List saved workspace logins",
		mutability: "read",
		output: HUMAN_JSON,
	},
	{
		name: "use",
		argHint: "<workspace>",
		surface: "local",
		summary: "Select the default workspace",
		mutability: "write",
		output: ["human"],
	},
	{
		// `surface: "local"` is the load-bearing part: this reads the git history
		// already on the caller's disk and calls no gateway, which is why it is
		// the one command with something true to say before an account has an
		// organization or a single Work Item in it.
		name: "who",
		argHint: "[--paths a,b] [--hours N]",
		surface: "local",
		summary: "Show which agents recently touched files in this repository",
		mutability: "read",
		output: HUMAN_JSON,
	},
	{
		name: "update",
		argHint: "[version]",
		surface: "local",
		summary: "Install or check a standalone CLI release",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: updateUsage,
	},
	{
		name: "rollback",
		surface: "local",
		summary: "Restore the retained previous standalone CLI",
		mutability: "write",
		output: HUMAN_JSON,
		help: updateUsage,
	},
	{
		name: "poppy",
		argHint: "<verb>",
		surface: "local",
		summary: "Send signed Poppy 1.0 requests as a simulated agent",
		mutability: "mixed",
		output: HUMAN_JSON,
		help: poppyUsage,
	},
	{
		name: "completion",
		argHint: "<bash|zsh|fish>",
		surface: "local",
		summary: "Print a bash, zsh or fish tab-completion script",
		mutability: "read",
		output: ["human"],
		help: completionUsage,
	},
	{
		name: "help",
		argHint: "[command]",
		surface: "local",
		summary: "Show the human map or versioned machine help",
		mutability: "read",
		output: HUMAN_JSON,
	},
];

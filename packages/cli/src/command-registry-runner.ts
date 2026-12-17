import { mcpUsage } from "./mcp-call";
import { channelUsage } from "./event-channel";
import { tediUsage, tedisUsage } from "./tedi";
import { agentUsage, codeUsage } from "./usage";
import { workVerbNames } from "./work";
import { workUsage } from "./work-usage";
import { laneUsage, runnerUsage, sessionUsage, schedulerUsage } from "./lane";
import type { TopLevelCommandSpec } from "./command-registry";

const HUMAN_JSON = ["human", "json"] as const;

export const RUNNER_COMMANDS: readonly TopLevelCommandSpec[] = [
	{
		name: "agent",
		argHint:
			"<enroll|start|status|checkpoint|finish|reconcile|rename|migrate-store>",
		surface: "mixed",
		summary: "Manage a governed external Agent-Session",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: agentUsage,
	},
	{
		name: "tedi",
		argHint: "<target> <verb>",
		surface: "mixed",
		summary: "Delegate to or inspect one tedi agent",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: tediUsage,
	},
	{
		name: "tedis",
		argHint: "sessions <tedi>",
		surface: "gateway-direct",
		summary: "List a tedi's session state",
		mutability: "read",
		approval: "none",
		output: HUMAN_JSON,
		help: tedisUsage,
	},
	{
		name: "code",
		argHint: '"<js>"',
		surface: "gateway-direct",
		summary: "Run stateless JavaScript on the org MCP gateway",
		mutability: "mixed",
		approval: "explicit",
		output: HUMAN_JSON,
		help: codeUsage,
	},
	{
		name: "mcp",
		argHint: "call <method>",
		surface: "gateway-direct",
		summary: "Send one raw MCP JSON-RPC request with the stored login",
		mutability: "mixed",
		approval: "explicit",
		output: ["json"],
		help: mcpUsage,
	},
	{
		name: "channel",
		argHint: "claude|codex <thread> [<event>...]",
		surface: "gateway-direct",
		summary: "Deliver Tedix events into a Claude Code or Codex session",
		mutability: "read",
		output: ["ndjson"],
		help: channelUsage,
	},
	{
		name: "work",
		argHint: "<verb>",
		surface: "gateway-recipe",
		summary: "Coordinate governed Work Items",
		mutability: "mixed",
		approval: "explicit",
		output: ["human", "json", "ndjson"],
		help: workUsage,
		verbs: workVerbNames,
	},
	{
		name: "runner",
		argHint: "serve|remote-job",
		surface: "mixed",
		summary: "Run assigned Work on this machine",
		mutability: "write",
		output: HUMAN_JSON,
		help: () => runnerUsage,
	},
	{
		name: "scheduler",
		argHint: "placement",
		surface: "mixed",
		summary: "Show how the Scheduler selects an agent for Work",
		mutability: "read",
		output: HUMAN_JSON,
		help: () => schedulerUsage,
	},
	{
		name: "session",
		argHint: "run|start|heartbeat|done|fail|brief|import|report",
		surface: "gateway-recipe",
		summary: "Run an agent or report progress on its Attempt",
		mutability: "write",
		output: HUMAN_JSON,
		help: () => sessionUsage,
	},
	{
		name: "lane",
		verbs: () => [
			"serve",
			"remote-job",
			"routing",
			"run",
			"start",
			"heartbeat",
			"done",
			"fail",
			"brief",
			"import",
			"report",
		],
		surface: "gateway-recipe",
		summary: "Previous names for runner, scheduler and session commands",
		mutability: "write",
		output: HUMAN_JSON,
		help: () => laneUsage,
	},
];

import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import type { InspectViewOptions } from "./format-payloads";
import type { InteractiveOAuthScopeProfile } from "./oauth-scope-selection";

export {
	CLI_VERSION,
	defaultConversationId,
	firstWord,
	IS_STANDALONE_BUILD,
	looksLikeUuid,
	managedByDesktopApp,
	selfCommand,
	withTimeout,
} from "./command-helpers";

export const LEASE_WORKER_ENV = "TEDIX_INTERNAL_LEASE_WORKER";
/** Time for the runner's settlement POST, independent of CLI startup and discovery. */
export const SETTLE_SEND_BUDGET_MS = 60_000;

export interface AuthResolution {
	cleanup?: () => Promise<void>;
	credentialProvider?: () => Promise<Record<string, string>>;
	/** Drop a cached credential the gateway rejected; the provider then re-exchanges. */
	discardCredential?: () => void;
	headers: Record<string, string>;
	mcpUrl?: string;
	/** Organization pinned by a verified external-agent profile. */
	organization?: string;
	oauthProvider?: OAuthClientProvider;
	/** Capability scopes an external-agent principal was enrolled with. */
	scopes?: string[];
	source: string;
}

export type GoalLoopEvaluator = "deterministic" | "adversarial" | "work_items";

export interface CliOptions {
	artifactLimit?: number;
	channel?: string;
	conversationId: string;
	cursor?: string;
	offset?: string;
	thread?: string;
	delegateToTediId?: string;
	delegationWorkItemId?: string;
	/** `--verify <cmd>`: the delegated tedi must run it and quote its output before reporting. */
	verifyCommand?: string;
	follow: boolean;
	/** `status --watch [seconds]`: refresh interval in ms. */
	watchIntervalMs?: number;
	followExplicit?: boolean;
	goalBudgetUsd?: number;
	goalCondition?: string;
	goalEvaluator?: GoalLoopEvaluator;
	goalMaxTurns?: number;
	goalObjectiveId?: string;
	harnessVersionId?: string;
	idempotencyKey?: string;
	includeArchived: boolean;
	updateCheck?: boolean;
	updateForce?: boolean;
	/** Skip the confirmation question of commands that ask one. */
	yes?: boolean;
	/** `tedix open --print`: print the page address instead of opening it. */
	print?: boolean;
	inspectView?: InspectViewOptions;
	webhookEvents?: string[];
	help?: boolean;
	/** True when argv named a command instead of defaulting to interactive chat. */
	commandExplicit?: boolean;
	/** `tedix help --map`; human alias of `tedix help --all`. */
	helpMap?: boolean;
	json: boolean;
	/** `tedix code --meta`: include the gateway execution envelope. */
	codeMetadata?: boolean;
	/** Explicit call-local operator approval for a destructive Code Mode call. */
	codeDestructiveApprovalReason?: string;
	limit?: number;
	/** `tedix harness compare --base`: the version to compare against. */
	harnessBase?: string;
	usagePeriod?: string;
	usageTedi?: string;
	usageSource?: string;
	usageModel?: string;
	/** `tedix models list --provider`. */
	modelsProvider?: string;
	tediMemoryRevisions?: boolean;
	staleAccounts?: boolean;
	noColor: boolean;
	poll: boolean;
	pollIntervalMs: number;
	pollTimeoutMs: number;
	prompt?: string;
	/** Shell words after the command, unjoined, so a quoted value with spaces stays one argument. */
	positionals?: string[];
	repoContext: boolean;
	requireCodeProof: boolean;
	requireWorkstation: boolean;
	search?: string;
	url: string;
	urlExplicit?: boolean;
	version?: boolean;
	workspace?: string;
	organization?: string;
	oauthScopeProfile?: InteractiveOAuthScopeProfile;
	all?: boolean;
	deckUntil?: string;
	// `tedix work` verb-group flags (parsed in work-options.ts, consumed by runWork).
	workCommand?: string[];
	workAs?: string;
	workRepoKey?: string;
	workPaths?: string[];
	workChangesFrom?: string;
	workTools?: string[];
	workProject?: string;
	workParent?: string;
	workEpic?: string;
	workDisposition?: string;
	workMine?: boolean;
	workReason?: string;
	workOf?: string;
	workNote?: string;
	workEvent?: string;
	workCampaign?: string;
	workContentIds?: string;
	workValidUntil?: string;
	workSession?: string;
	/** `work delegate`: subagent|session, the target name, and --done <id>. */
	workVia?: string;
	workTo?: string;
	workDone?: string;
	/** `work handoff`: target coding host. */
	workHost?: string;
	/** `work handoff`: explicitly launch the host after a read-only preview. */
	workLaunch?: boolean;
	workEvidence?: string;
	/** `work accept`: plain-language --done-when text. */
	workDoneWhen?: string;
	workTaskContract?: string;
	/** Structured Work factory procedure input: inline JSON or @path. */
	workInput?: string;
	workOutcome?: string;
	/** `work settle`: repeatable --commit values, in the order given. */
	workCommits?: string[];
	workClaimKey?: string;
	workEvidenceKind?: string;
	workEvidenceMediaType?: string;
	workEvidenceLabel?: string;
	workEvidenceMetadata?: string;
	/** `work interaction-respond --no-deliver`: a closure the session need not see. */
	workNoDeliver?: boolean;
	// `tedix work create` guided-creation flags.
	workDesc?: string;
	/** `work edit`: new title, risk level, and a file holding the new description. */
	workTitle?: string;
	/** `work edit`: exact Work version to compare before applying the edit. */
	workExpectedVersion?: string;
	workRisk?: string;
	workDescriptionFile?: string;
	/** `work edit`: owner renewal of a task deadline and of operational purpose. */
	workTaskDeadline?: string;
	workRenewPurpose?: boolean;
	/** `work create`: keep the task on the tool named by --executor. */
	workOnlyExecutor?: boolean;
	/** `work create --owner <type>:<id>` (parsed as the shared `--owner`). */
	workOwner?: string;
	workKind?: string;
	workPriority?: string;
	workReviewPolicy?: string;
	workApprovalReviewer?: string;
	workObjective?: string;
	workClass?: string;
	workExpires?: string;
	/** `work list`: server-side executor filter (human|tedi|codex|claude-code|devin). */
	workExecutor?: string;
	/** `work create`/`edit`: exact model the executor must run (`key/aws-bedrock/<model>`). */
	workModel?: string;
	/** `work activity`: lookback duration or ISO timestamp. */
	workSince?: string;
	/** `work outcomes`: end of the window, a duration ago or an ISO instant. */
	workUntil?: string;
	/** `work list`: keep items created or changed at or after this instant. */
	workChangedSince?: string;
	/** `work list`: keep items created or changed at or before this instant. */
	workChangedUntil?: string;
	/** `work list`: keep accepted Work whose readiness is ready, or not ready. */
	workReadiness?: string;
	/** `work clusters`: explicit tedi executor for an operator credential. */
	workExecutorTedi?: string;
	/** `work start`: provision an isolated local Git worktree after admission. */
	workWorktree?: boolean;
	workLane?: boolean;
	/** `work message --interrupt`: apply the follow-up right away. */
	workInterrupt?: boolean;
	/** Optional parent directory for `work start --worktree`. */
	workWorktreeRoot?: string;
	/** Explicitly let a human OAuth operator terminally transition from a harness. */
	workOperatorOverride?: boolean;
	/** `work confirm --contradicts`: assert the settled claim is false. */
	workContradicts?: boolean;
	/** `work comment --changes-question`: the note changes what an open question asks. */
	workChangesQuestion?: boolean;
	workEditComment?: string;
	workDeleteComment?: string;
	/** `tedix who --paths a,b`: limit the check to these paths. */
	whoPaths?: string;
	/** `tedix who --hours N`: how far back to look. Defaults to 24. */
	whoHours?: string;
	skillSaveDir?: string;
	// `tedix flow` verb-group flags (parsed in flow-options.ts, consumed by runFlowCommand).
	/** `flow run --file <plan.ts>`: source + `/* tedix *\/` manifest in one file. */
	flowFile?: string;
	/** Every `--file` in order (`skill edit --file SKILL.md --file scripts/x.ts`). */
	flowFiles?: string[];
	/** `flow run|status --watch[=seconds]`: poll to terminal instead of returning. */
	flowWatch?: number;
	/** Repeatable `flow run --param k=v`. */
	flowParam?: string[];
	/** `flow run --params '<json>'` / `mcp call --params '<json>'`: whole params object. */
	flowParams?: string;
	/** Repeatable `mcp call --header name=value`. */
	mcpHeader?: string[];
	/** `flow run --title <text>`: override the manifest-derived skill title. */
	flowTitle?: string;
	/** `flow run --skill <uuid>`: run an existing executable skill. */
	flowSkill?: string;
	// `tedix factory` flags (parsed in factory-options.ts).
	factoryGoal?: string;
	factoryOwner?: string;
	factoryCadence?: string;
	factoryEveryHours?: string;
	factoryOutput?: string;
	factoryOutputKind?: string;
	factoryTemplate?: string;
	factorySlug?: string;
	factoryName?: string;
	factoryMaxProposals?: string;
	factoryWorkspaceId?: string;
	factoryDryRun?: boolean;
	outputWorkspaceId?: string;
	outputKind?: string;
	// `tedix agent start` immutable executor/session provenance.
	agentKey?: string;
	agentDisplayName?: string;
	agentHarness?: string;
	agentHarnessVersion?: string;
	agentModelProvider?: string;
	agentModelId?: string;
	agentModelVersion?: string;
	agentScopes?: string[];
	agentNoHandoffReason?: string;
	agentZeroWorkReason?: string;
	agentStaleBefore?: string;
	agentArtifactRef?: string;
	outputFormat?: string;
	outputRevision?: number;
	outputSheet?: string;
	// `tedix audit` flags (parsed in audit-options.ts).
	audit?: import("./audit").AuditFilterOptions & {
		format?: string;
		out?: string;
	};
	// `tedix memory export` flags (parsed in memory-options.ts).
	memoryTransfer?: { workspace?: string; tedi?: string; out?: string };
	// `tedix poppy` flags (parsed in poppy-options.ts).
	poppy?: {
		clientId?: string;
		keyFile?: string;
		clientName?: string;
		company?: string;
		identity?: string;
		surface?: string;
		sessionId?: string;
		method?: string;
		body?: string;
		text?: string;
		unsigned?: boolean;
		allowInternal?: boolean;
	};
}

/** Credentials an exported agent identity would use instead of the signed-in user. */
export const AGENT_IDENTITY_ENV = [
	"TEDIX_EXTERNAL_AGENT",
	"TEDIX_AGENT_SESSION",
	"TEDIX_MCP_BEARER_TOKEN",
	"TEDIX_MCP_API_KEY",
] as const;

export interface InteractiveCommandSpec {
	argHint?: string;
	name: string;
	summary: string;
}

/**
 * Commands with semantics owned by the Ink REPL rather than the generic CLI
 * registry. Keeping them declarative makes typeahead and help agree, while
 * avoiding collisions with `/runs` and `/rename` from the non-interactive CLI.
 */
export const INTERACTIVE_COMMANDS: readonly InteractiveCommandSpec[] = [
	{ name: "help", summary: "Show this command reference" },
	{ name: "exit", summary: "Quit after active runs settle" },
	{ argHint: "[prefix]", name: "runs", summary: "List in-flight runs" },
	{
		argHint: "compact|full|errors",
		name: "activity",
		summary: "Set nested tool and delegation detail",
	},
	{
		argHint: "<message>",
		name: "parallel",
		summary: "Start an explicit sibling Home run",
	},
	{ name: "wait", summary: "Wait for in-flight runs to settle" },
	{ name: "workspaces", summary: "List logged-in workspaces" },
	{
		argHint: "[workspace]",
		name: "use",
		summary: "Select a workspace for the next launch",
	},
	{ argHint: "[search]", name: "sessions", summary: "List Home conversations" },
	{
		argHint: "<n|id|name>",
		name: "resume",
		summary: "Switch Home conversation",
	},
	{ argHint: "[name]", name: "new", summary: "Start fresh Home context" },
	{ argHint: "<title>", name: "rename", summary: "Rename this conversation" },
	{
		argHint: "[focus]",
		name: "compact",
		summary: "Carry a focused brief into a fresh session",
	},
];

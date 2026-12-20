import type { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import type { AgentStepParser } from "./lane-step-parsers";
import type { TranscriptParser } from "./lane-transcript-parsers";
import type { OwnKeyHarness } from "./own-key-credential";

/** Session and turn launch for an agent that is not behind an AgentAdapter. */
export interface AgentLaunchHooks {
	openThread(input: {
		cwd: string;
		model?: string;
		resume?: string;
		executable?: string;
		timeoutMs?: number;
	}): Promise<{
		thread: { id: string; cliVersion: string; path?: string };
		model: string;
		modelProvider: string;
	}>;
	/** Command for one turn; empty when the runner supplies none. */
	turnCommand(threadId: string): string[];
}

export interface SupervisorResume {
	argv(
		session: string,
		prompt: string,
		input: string,
		output: string,
	): [string, ...string[]];
	/** Writes a receipt to the export file after the turn instead of streaming it. */
	exportsReceipt?: true;
	confirmTimeoutMs?: number;
	/** This resume command must not receive the local Lead credential. */
	acceptsLeadCredential?: false;
}

export interface AgentTraits {
	/** Local command resolution and whether the lane starts it through AgentAdapter. */
	program?: { resolve: () => string; nativeAdapter?: true };
	/** Model provider recorded in telemetry when the route names none. */
	provider?: string;
	/** Environment that keeps a runner run's harness state in its own run folder. */
	runEnv?: (checkout: string) => NodeJS.ProcessEnv;
	/** Corresponding T3 driver and standalone read-only plan-usage protocol. */
	planLimits?: {
		driver: string;
		probe?: "app-server" | "agy" | "opencode-server";
		transcript?: "sessions" | "projects";
		backupCredits?: boolean;
		requiresWeeklyForecast?: boolean;
	};
	/**
	 * How the runner reads the harness's own model list, so it can offer a
	 * configured model through every provider the harness serves it from.
	 */
	modelCatalog?: "opencode-models" | "devin-models";
	/** Cached sign-in and health check run before a lane starts on this machine. */
	localPreflight?: "codex-doctor" | "claude-init" | "opencode-config";
	/** Runner that serves machine tools when several are enabled. */
	prefersMachineTools?: boolean;
	/** Environment variable in which the agent publishes its own version. */
	versionEnv?: string;
	/** Value of `lane brief --host` that selects this agent. */
	hostFlag?: string;
	/** Clean stop for the local command; omit when none is confirmed. */
	interruptSignal?: NodeJS.Signals;
	/** Where per-run execution flags go in the command line. */
	flagInsertIndex?: number;
	/** Command-line flags for validated lane settings. */
	executionFlags?(settings: ReturnType<typeof executionSettings>): string[];
	/** A follow-up can be sent to the running agent. */
	followUps: boolean;
	/** Final answer is the bare JSON of --output-schema, in a result file. */
	schemaResult: boolean;
	/** Reads its own Work context; the runner passes no source checkout. */
	ownsWorkspace: boolean;
	/** Its transcript files can be read for telemetry and usage. */
	transcripts: boolean;
	/** Reads its transcript files into telemetry; see lane-transcript-parsers. */
	transcript?: TranscriptParser;
	/** Turns one native event into the steps people watching see. */
	stepParser?: AgentStepParser;
	/** Local usage ledger used to price a share of the native quota. */
	subscriptionUsageLedger?: "cumulative" | "messages";
	/** Turn and cost limits are enforced from its native usage. */
	usageLimits: boolean;
	/** Its adapter forwards Claude Code stream-json lines to the runner. */
	claudeStream: boolean;
	/** Runs through the sandboxed headless Work bridge and project hooks. */
	sandboxedWorkBridge: boolean;
	/** Strips `#variant` from the model flag before passing it to the adapter. */
	stripModelVariant: boolean;
	/** Derives telemetry provider from the `provider/model` prefix when unset. */
	providerFromModelPrefix: boolean;
	/** Passes `provider/model` as the `--model` flag to `lane run`. */
	providerPrefixedModel: boolean;
	/** Supports passing a reasoning effort setting to the agent. */
	supportsReasoningEffort: boolean;
	/** Loads AI Gateway credentials and disables auto-update in its child env. */
	gatewayChildEnv: boolean;
	/** Adapter delivers structured telemetry via `onEvent` instead of stdout lines. */
	streamsAdapterEvents: boolean;
	/** Requires the native session ID to match the admitted session key. */
	strictSessionId: boolean;
	/** Parses provider auth/route failure diagnostics from stream errors. */
	providerFailureDiagnostics: boolean;
	/** Pre-creates its ACP conversation thread before launching a turn. */
	precreatesAcpThread: boolean;
	/** Uses the default model from localExecutorModels when no --model is passed. */
	usesDefaultLocalModel: boolean;
	/** Fallback model when the route and executor definition have none. */
	defaultRoutingModel?: string;
	/** Uses the routing policy model override ahead of the route model. */
	usesPolicyModelOverride: boolean;
	/** Matches transcript session IDs against the runtime nativeId first. */
	transcriptMatchesNativeId: boolean;
	/** Fails the run if the ACP turn did not produce a completed result. */
	requiresAcpResult: boolean;
	/** Emits deduplicated step-JSON events from stdout lines. */
	streamsStepJson: boolean;
	/** Emits live steps via a JSONL step log file. */
	stepLog: boolean;
	/** Step-log entries count as stall-monitor progress. */
	stepLogAdvancesStall: boolean;
	/** Captures plain-text stdout as the final message rather than JSON lines. */
	plainTextStdout: boolean;
	/** Runs the turn remotely so the local wrapper cannot cancel it on stall. */
	remoteTurn: boolean;
	/** An executor reference of this agent carries a tedi id. */
	executorIdIsTedi: boolean;
	/** Emits the final message as a fallback step when no message step was logged. */
	emitFinalMessageStep: boolean;
	/** Assignment only matches local lanes when executorType is external_agent. */
	requiresExternalAgentAssignment: boolean;
	/** An explicit assignment stays on this tool; routing never moves it to another. */
	keepsAssignment: boolean;
	/** How the dispatcher probes availability for this executor. */
	probeKind: "local" | "hosted" | "remote-workspace";
	/** Requires an extra sandbox/headless availability check before dispatch. */
	requiresSandboxStatusCheck: boolean;
	/** Runs one dispatcher per project when its runner names a project. */
	dispatcherPerProject: boolean;
	/** Re-checks cached availability right before skipping/dispatching. */
	requiresPreDispatchAvailabilityCheck: boolean;
	/** Tracks per-provider pick load for multi-provider routing. */
	tracksProviderLoad: boolean;
	/** Skips local binary preflight (handled by its host probe). */
	skipsLocalPreflight: boolean;
	/** Runs preflight once per configured/routed model. */
	preflightPerModel: boolean;
	/** Hosted multi-provider executor supporting tiered provider routes. */
	hostedMultiProvider: boolean;
	/** Supports structured per-provider model options instead of a single effort value. */
	supportsModelOptions: boolean;
	/** Must run in a registered repository (never repo-free). */
	requiresRepository: boolean;
	/** Reuses a previously allocated session that never started a turn. */
	reusesUnstartedSession: boolean;
	/** Starts a fresh session per Attempt unless adopting a live run. */
	freshSessionPerAttempt: boolean;
	/** Forces a fresh session after a safe-to-retry provider stall. */
	freshSessionAfterProviderStall: boolean;
	/** Requires the selected model to appear in the configured tool menu. */
	requiresConfiguredModelMenu: boolean;
	/** Requires the selected model to match policy.tedi. */
	requiresPolicyWorkspaceModel: boolean;
	/** Skips resuming the provider session when adopting a pending turn end. */
	skipsResumeOnPendingTurnEnd: boolean;
	/** Retries once when the provider session lock is briefly held by a stopping process. */
	retriesBusySessionLock: boolean;
	/** Backs off per model provider instead of marking the whole executor unavailable. */
	perProviderBackoff: boolean;
	/** Does not resume interrupted work in the same provider session. */
	skipsInterruptedWorkResume: boolean;
	/** Allocates a fresh session on immutable_session_conflict before admission. */
	retriesImmutableSessionConflict: boolean;
	/** Records t3ThreadId in Attempt admission metadata. */
	recordsHostThreadId: boolean;
	/** Follow-ups wait for the current turn to end before starting another turn. */
	waitsForTurnBeforeFollowUp: boolean;
	/** Uses the dispatcher's machine workspace instructions in the brief. */
	machineWorkspace: boolean;
	/** Uses an isolated per-Attempt agent credential store directory. */
	isolatedAttemptStore: boolean;
	/** Extra commit attribution instruction appended to the brief for repo tasks. */
	commitAttributionNote?: string;
	/** Ignores transport-disconnect patterns in finalMessage text. */
	ignoresTransportDisconnectText: boolean;
	/** Non-adapter session and turn launch used by work-runner.ts. */
	launch?: AgentLaunchHooks;
	/** Headless resume of an existing native session by the supervisor. */
	supervisorResume?: SupervisorResume;
	/** How it runs on an organization's own key, when it can. */
	ownKeys?: OwnKeyHarness;
}

import type { LaneExecutionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { LEGACY_T3_STORAGE_NAME } from "@tedix/api-contract/utils/retained-session-migration";
import { randomUUID } from "node:crypto";
import { createAntigravityLaneThread } from "./antigravity-lane-thread";
import { antigravityCommand } from "./antigravity-config";
import { cursorCommand } from "./cursor-config";
import { createDevinLaneThread } from "./devin-lane-thread";
import localExecutorModels from "./local-executor-models.json";
import type { AgentStepParser } from "./lane-step-parsers";
import {
	antigravityStepParser,
	claudeCodeStepParser,
	codexStepParser,
	cursorStepParser,
	devinStepParser,
	opencodeStepParser,
	tediStepParser,
} from "./lane-step-parsers";
import {
	antigravityTranscriptParser,
	claudeTranscriptParser,
	codexTranscriptParser,
	type TranscriptParser,
} from "./lane-transcript-parsers";
import { CLI_VERSION } from "./shared";

/**
 * What the runner needs to know about an agent that is not a session
 * capability (see AgentCapabilities in ./agent-adapter). This file is the one
 * place outside an adapter allowed to name agents; `bun run lint:agent-names`
 * rejects agent-name comparisons anywhere else. Callers read a trait, never the
 * executor name. An unknown executor gets the conservative defaults.
 */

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

interface SupervisorResume {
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
	/** Corresponding T3 driver and standalone read-only plan-usage protocol. */
	planLimits?: {
		driver: string;
		probe?: "app-server" | "agy" | "opencode-server";
		transcript?: "sessions" | "projects";
		backupCredits?: boolean;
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
	/** Its active turn needs the runner's subprocess connection to stay open. */
	finishBeforeCliUpdate?: boolean;
	/** Where per-run execution flags go in the command line. */
	flagInsertIndex?: number;
	/** Command-line flags for validated lane settings. */
	executionFlags?(settings: LaneExecutionSettings): string[];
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
	/**
	 * The name in this executor's dispatcher folder key, when it differs from
	 * the executor name. A renamed executor keeps its folders, so their runs,
	 * receipts and checkouts stay with the same lane.
	 */
	dispatcherKeyName?: string;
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
	/** Non-adapter session and turn launch used by lane-serve.ts. */
	launch?: AgentLaunchHooks;
	/** Headless resume of an existing native session by the supervisor. */
	supervisorResume?: SupervisorResume;
	/** How it runs on an organization's own key, when it can. */
	ownKeys?: OwnKeyHarness;
}

/** Temporary credentials issued for one Attempt. */
export type OwnKeyCredential =
	| {
			vendor: "aws-bedrock";
			region: string;
			accessKeyId: string;
			secretAccessKey: string;
			sessionToken: string;
	  }
	| RelayCredential;

export type RelayCredential = {
	vendor: "gateway" | "anthropic" | "openai" | "google" | "azure-openai";
	model: string;
	baseUrl: string;
	apiKey: string;
};

type OwnKeySetupRoute =
	| { vendor: "aws-bedrock"; region: string }
	| Pick<RelayCredential, "vendor" | "model">;

/** An agent that can run a route on an organization's own key or gateway. */
export interface OwnKeyHarness {
	providers: Partial<Record<OwnKeyCredential["vendor"], string>>;
	/** Some agents take a bare model rather than a provider-qualified one. */
	bareModel?: true;
	/** A long-lived setup process needs a local relay before admission. */
	setupRelay?: true;
	env(credential: OwnKeyCredential): NodeJS.ProcessEnv;
	/** Configure the provider for setup without giving it a usable key. */
	setupEnv?(route: OwnKeySetupRoute): NodeJS.ProcessEnv;
}

function claudeRelayEnv(credential: RelayCredential): NodeJS.ProcessEnv {
	return {
		ANTHROPIC_API_KEY: credential.apiKey,
		ANTHROPIC_BASE_URL: credential.baseUrl.replace(/\/v1\/?$/, ""),
		ANTHROPIC_AUTH_TOKEN: undefined,
		CLAUDE_CODE_USE_BEDROCK: undefined,
		CLAUDE_CODE_USE_VERTEX: undefined,
		CLAUDE_CODE_USE_FOUNDRY: undefined,
	};
}

function openCodeOwnKeyEnv(credential: OwnKeyCredential): NodeJS.ProcessEnv {
	if (credential.vendor === "aws-bedrock")
		return openCodeBedrockEnv(credential);
	// The relay serves Gemini API and Azure OpenAI keys as Chat Completions.
	if (
		credential.vendor === "gateway" ||
		credential.vendor === "google" ||
		credential.vendor === "azure-openai"
	)
		return openCodeGatewayEnv(credential);
	const keyName =
		credential.vendor === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
	return {
		[keyName]: credential.apiKey,
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers: {
				[credential.vendor]: {
					settings: { baseURL: credential.baseUrl, apiKey: credential.apiKey },
					models: { [credential.model]: { modelID: credential.model } },
				},
			},
		}),
	};
}

const SETUP_RELAY = {
	baseUrl: "https://gateway-relay.invalid/v1",
	apiKey: "tedix-session-setup",
};

/** Static credentials outrank any AWS profile in the user's OpenCode config. */
function openCodeBedrockEnv(
	credential: Extract<OwnKeyCredential, { vendor: "aws-bedrock" }>,
): NodeJS.ProcessEnv {
	return {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers: {
				"amazon-bedrock": {
					settings: {
						region: credential.region,
						credentials: {
							accessKeyId: credential.accessKeyId,
							secretAccessKey: credential.secretAccessKey,
							sessionToken: credential.sessionToken,
							region: credential.region,
						},
					},
				},
			},
		}),
	};
}

/** OpenCode's provider id for a Chat Completions model behind Tedix's relay. */
const OPENCODE_GATEWAY_PROVIDER = "tedix-gateway";

/** An OpenCode provider that reaches one model through Tedix's relay. */
function openCodeGatewayEnv(credential: RelayCredential): NodeJS.ProcessEnv {
	return {
		OPENCODE_CONFIG_CONTENT: JSON.stringify({
			providers: {
				[OPENCODE_GATEWAY_PROVIDER]: {
					name: "Tedix gateway",
					package: "@opencode/ai/providers/openai-compatible",
					settings: { baseURL: credential.baseUrl, apiKey: credential.apiKey },
					models: { [credential.model]: { modelID: credential.model } },
				},
			},
		}),
	};
}

const DEFAULTS: AgentTraits = {
	followUps: true,
	schemaResult: false,
	ownsWorkspace: false,
	transcripts: false,
	usageLimits: false,
	claudeStream: false,
	sandboxedWorkBridge: false,
	stripModelVariant: false,
	providerFromModelPrefix: false,
	providerPrefixedModel: false,
	supportsReasoningEffort: true,
	gatewayChildEnv: false,
	streamsAdapterEvents: false,
	strictSessionId: false,
	providerFailureDiagnostics: false,
	precreatesAcpThread: false,
	usesDefaultLocalModel: false,
	usesPolicyModelOverride: false,
	transcriptMatchesNativeId: false,
	requiresAcpResult: false,
	streamsStepJson: false,
	stepLog: false,
	stepLogAdvancesStall: false,
	plainTextStdout: false,
	remoteTurn: false,
	executorIdIsTedi: false,
	emitFinalMessageStep: false,
	requiresExternalAgentAssignment: false,
	keepsAssignment: false,
	probeKind: "local",
	requiresSandboxStatusCheck: false,
	requiresPreDispatchAvailabilityCheck: false,
	dispatcherPerProject: false,
	tracksProviderLoad: false,
	skipsLocalPreflight: false,
	preflightPerModel: false,
	hostedMultiProvider: false,
	supportsModelOptions: false,
	requiresRepository: false,
	reusesUnstartedSession: false,
	freshSessionPerAttempt: false,
	freshSessionAfterProviderStall: false,
	requiresConfiguredModelMenu: false,
	requiresPolicyWorkspaceModel: false,
	skipsResumeOnPendingTurnEnd: false,
	retriesBusySessionLock: false,
	perProviderBackoff: false,
	skipsInterruptedWorkResume: false,
	retriesImmutableSessionConflict: false,
	recordsHostThreadId: false,
	waitsForTurnBeforeFollowUp: false,
	machineWorkspace: false,
	isolatedAttemptStore: false,
	ignoresTransportDisconnectText: false,
};

const TRAITS: Record<string, Partial<AgentTraits>> = {
	codex: {
		program: { resolve: () => "codex", nativeAdapter: true },
		finishBeforeCliUpdate: true,
		supervisorResume: {
			argv: (session) => [
				"codex",
				"exec",
				"--skip-git-repo-check",
				"--json",
				"resume",
				session,
				"-",
			],
		},
		stepParser: codexStepParser,
		transcript: codexTranscriptParser,
		planLimits: {
			driver: "codex",
			probe: "app-server",
			transcript: "sessions",
			backupCredits: true,
		},
		provider: "openai",
		localPreflight: "codex-doctor",
		prefersMachineTools: true,
		versionEnv: "CODEX_VERSION",
		interruptSignal: "SIGINT",
		flagInsertIndex: 2,
		executionFlags: ({ effort, permission }) => [
			"-c",
			`model_reasoning_effort=${JSON.stringify(effort)}`,
			"-c",
			`sandbox_mode=${JSON.stringify(permission!.sandbox)}`,
			"-c",
			`approval_policy=${JSON.stringify(permission!.approval)}`,
		],
		schemaResult: true,
		transcripts: true,
		subscriptionUsageLedger: "cumulative",
		usageLimits: true,
		ownKeys: {
			providers: { openai: "tedix-attempt" },
			bareModel: true,
			setupRelay: true,
			env: (credential) =>
				credential.vendor === "openai"
					? {
							OPENAI_API_KEY: credential.apiKey,
							TEDIX_CODEX_ATTEMPT_RELAY_URL: credential.baseUrl,
						}
					: {},
		},
	},
	"claude-code": {
		program: { resolve: () => "claude", nativeAdapter: true },
		supervisorResume: {
			argv: (session) => [
				"claude",
				"-p",
				"--resume",
				session,
				"--output-format",
				"stream-json",
				"--verbose",
			],
		},
		stepParser: claudeCodeStepParser,
		transcript: claudeTranscriptParser,
		planLimits: { driver: "claudeAgent", transcript: "projects" },
		provider: "anthropic",
		localPreflight: "claude-init",
		hostFlag: "claude",
		interruptSignal: "SIGINT",
		flagInsertIndex: 1,
		executionFlags: ({ effort, permission }) => [
			"--effort",
			effort!,
			"--permission-mode",
			permission!.mode!,
		],
		transcripts: true,
		usageLimits: true,
		claudeStream: true,
		subscriptionUsageLedger: "messages",
		ownKeys: {
			providers: { anthropic: "anthropic" },
			bareModel: true,
			env: (credential) =>
				credential.vendor === "anthropic" ? claudeRelayEnv(credential) : {},
			setupEnv: (route) =>
				route.vendor === "anthropic"
					? claudeRelayEnv({ ...route, ...SETUP_RELAY })
					: {},
		},
	},
	devin: {
		program: { resolve: () => "devin" },
		supervisorResume: {
			argv: (session, _prompt, input, output) => [
				"devin",
				"-p",
				"-r",
				session,
				"--respect-workspace-trust",
				"false",
				"--prompt-file",
				input,
				"--export",
				output,
			],
			exportsReceipt: true,
			confirmTimeoutMs: 15 * 60_000,
			acceptsLeadCredential: false,
		},
		stepParser: devinStepParser,
		provider: "devin",
		executionFlags: ({ permission }) => [
			"--permission-mode",
			permission!.mode!,
		],
		usageLimits: true,
		modelCatalog: "devin-models",
		defaultRoutingModel: "swe-2-1-high",
		ownsWorkspace: true,
		sandboxedWorkBridge: true,
		stepLog: true,
		plainTextStdout: true,
		requiresSandboxStatusCheck: true,
		skipsResumeOnPendingTurnEnd: true,
		retriesBusySessionLock: true,
		skipsInterruptedWorkResume: true,
		retriesImmutableSessionConflict: true,
		commitAttributionNote:
			"Disable automatic Devin attribution and add Co-Authored-By: Devin <noreply@devin.ai> to that trailer paragraph. Return every resulting full commit SHA.",
		ignoresTransportDisconnectText: true,
		launch: {
			openThread: (i) =>
				createDevinLaneThread(
					i.cwd,
					i.executable ?? "devin",
					i.model,
					i.timeoutMs ?? 30_000,
					i.resume,
				),
			turnCommand: () => ["devin"],
		},
	},
	antigravity: {
		program: { resolve: () => antigravityCommand() ?? "agy" },
		supervisorResume: {
			argv: (session, prompt) => [
				antigravityCommand() ?? "agy",
				"-p",
				prompt,
				"--output-format",
				"stream-json",
				"--resume",
				session,
			],
		},
		stepParser: antigravityStepParser,
		transcript: antigravityTranscriptParser,
		planLimits: { driver: "antigravity", probe: "agy" },
		provider: "google",
		executionFlags: ({ effort, permission }) => [
			"--effort",
			effort!,
			...(permission!.mode === "bypassPermissions"
				? ["--dangerously-skip-permissions"]
				: ["--mode", permission!.mode!]),
		],
		usageLimits: true,
		precreatesAcpThread: true,
		usesDefaultLocalModel: true,
		defaultRoutingModel: localExecutorModels.antigravity,
		transcriptMatchesNativeId: true,
		requiresAcpResult: true,
		streamsStepJson: true,
		launch: {
			openThread: (i) =>
				createAntigravityLaneThread(
					i.cwd,
					i.model,
					i.resume,
					i.executable,
					i.timeoutMs,
				),
			turnCommand: (threadId) => [
				antigravityCommand() ?? "agy",
				"--output-format",
				"stream-json",
				"--conversation",
				threadId,
				"--print-timeout",
				"0",
			],
		},
	},
	cursor: {
		program: { resolve: () => cursorCommand() ?? "agent", nativeAdapter: true },
		supervisorResume: {
			argv: (session) => [
				"agent",
				"-p",
				"--output-format",
				"stream-json",
				"--resume",
				session,
				"--trust",
			],
		},
		stepParser: cursorStepParser,
		provider: "cursor",
		executionFlags: ({ permission }) =>
			permission!.mode === "force" ? ["--force"] : [],
		usageLimits: true,
		streamsAdapterEvents: true,
	},
	opencode: {
		program: { resolve: () => "opencode", nativeAdapter: true },
		supervisorResume: {
			argv: (session) => [
				"opencode",
				"run",
				"--session",
				session,
				"--format",
				"json",
			],
		},
		stepParser: opencodeStepParser,
		planLimits: { driver: "opencode", probe: "opencode-server" },
		localPreflight: "opencode-config",
		executionFlags: ({ permission }) =>
			permission!.mode === "auto" ? ["--auto"] : [],
		modelCatalog: "opencode-models",
		usesPolicyModelOverride: true,
		usageLimits: true,
		stripModelVariant: true,
		providerFromModelPrefix: true,
		providerPrefixedModel: true,
		supportsReasoningEffort: false,
		gatewayChildEnv: true,
		streamsAdapterEvents: true,
		strictSessionId: true,
		providerFailureDiagnostics: true,
		preflightPerModel: true,
		freshSessionAfterProviderStall: true,
		requiresConfiguredModelMenu: true,
		retriesImmutableSessionConflict: true,
		ownKeys: {
			providers: {
				"aws-bedrock": "amazon-bedrock",
				gateway: OPENCODE_GATEWAY_PROVIDER,
				anthropic: "anthropic",
				openai: "openai",
				google: OPENCODE_GATEWAY_PROVIDER,
				"azure-openai": OPENCODE_GATEWAY_PROVIDER,
			},
			env: openCodeOwnKeyEnv,
			// Setup needs a configured provider to select the model before admission.
			setupEnv: (route) =>
				openCodeOwnKeyEnv(
					route.vendor === "aws-bedrock"
						? {
								...route,
								accessKeyId: "tedix-session-setup",
								secretAccessKey: "tedix-session-setup",
								sessionToken: "tedix-session-setup",
							}
						: { ...route, ...SETUP_RELAY },
				),
		},
	},
	tedi: {
		stepParser: tediStepParser,
		provider: "tedix",
		ownsWorkspace: true,
		stepLog: true,
		stepLogAdvancesStall: true,
		plainTextStdout: true,
		remoteTurn: true,
		executorIdIsTedi: true,
		emitFinalMessageStep: true,
		requiresExternalAgentAssignment: true,
		keepsAssignment: true,
		probeKind: "remote-workspace",
		requiresPreDispatchAvailabilityCheck: true,
		requiresPolicyWorkspaceModel: true,
		retriesImmutableSessionConflict: true,
		waitsForTurnBeforeFollowUp: true,
		machineWorkspace: true,
		launch: {
			openThread: async (i) => ({
				thread: { id: i.resume ?? randomUUID(), cliVersion: CLI_VERSION },
				model: i.model!,
				modelProvider: "tedix",
			}),
			turnCommand: () => [],
		},
	},
	t3: {
		dispatcherPerProject: true,
		// Named before the T3 rename (Work 4b480f1b).
		dispatcherKeyName: LEGACY_T3_STORAGE_NAME,
		probeKind: "hosted",
		tracksProviderLoad: true,
		skipsLocalPreflight: true,
		hostedMultiProvider: true,
		supportsModelOptions: true,
		requiresRepository: true,
		reusesUnstartedSession: true,
		freshSessionPerAttempt: true,
		perProviderBackoff: true,
		recordsHostThreadId: true,
		waitsForTurnBeforeFollowUp: true,
		isolatedAttemptStore: true,
	},
};

export function agentTraits(executor: string): AgentTraits {
	return { ...DEFAULTS, ...TRAITS[executor] };
}

/** The executor a `--host` value names; Codex when it names none. */
export function executorForHost(host: string | undefined): string {
	return (
		Object.entries(TRAITS).find(
			([, traits]) => traits.hostFlag === host,
		)?.[0] ?? "codex"
	);
}

interface LocalSessionTraits {
	/** How the supervisor may deliver to a captured local session. */
	answerDelivery: "queue-or-resume" | "resume-when-closed" | "resume";
	/** The original spelling of a case-sensitive session ID is required. */
	requiresNativeSession?: boolean;
	/** What the supervisor can do with drafts after the hooks stop waiting. */
	draftDelivery: "queue" | "observe" | "skip";
}

const LOCAL_SESSION_TRAITS = {
	codex: { answerDelivery: "queue-or-resume", draftDelivery: "queue" },
	"claude-code": {
		answerDelivery: "resume-when-closed",
		draftDelivery: "observe",
	},
	devin: { answerDelivery: "resume", draftDelivery: "skip" },
	opencode: {
		answerDelivery: "resume",
		requiresNativeSession: true,
		draftDelivery: "observe",
	},
} satisfies Record<string, LocalSessionTraits>;

export type LocalSessionHost = keyof typeof LOCAL_SESSION_TRAITS;

export function isLocalSessionHost(host: unknown): host is LocalSessionHost {
	return typeof host === "string" && Object.hasOwn(LOCAL_SESSION_TRAITS, host);
}

export function localSessionTraits(host: LocalSessionHost): LocalSessionTraits {
	return LOCAL_SESSION_TRAITS[host];
}

interface WorkHandoffHost {
	executor: LocalSessionHost;
	exactChat: boolean;
	launchFlags(cwd: string): string[];
}

export const workHandoffHosts = {
	codex: {
		executor: "codex",
		exactChat: true,
		// A fresh process dispatches the plugin SessionStart hook.
		launchFlags: (cwd) => ["--no-daemon", "-C", cwd],
	},
	claude: { executor: "claude-code", exactChat: false, launchFlags: () => [] },
} satisfies Record<string, WorkHandoffHost>;

export function isWorkHandoffHost(
	host: unknown,
): host is keyof typeof workHandoffHosts {
	return typeof host === "string" && Object.hasOwn(workHandoffHosts, host);
}

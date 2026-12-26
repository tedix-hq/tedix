import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { AgentTraits } from "./agent-trait-types";
import { createAntigravityLaneThread } from "./antigravity-lane-thread";
import { antigravityCommand } from "./antigravity-config";
import { cursorCommand } from "./cursor-config";
import { openCodeRunDatabase } from "./opencode-lane-env";
import { createDevinLaneThread } from "./devin-lane-thread";
import localExecutorModels from "./local-executor-models.json";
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
} from "./lane-transcript-parsers";
import {
	claudeRelayEnv,
	OPENCODE_GATEWAY_PROVIDER,
	openCodeOwnKeyEnv,
	SETUP_RELAY,
} from "./own-key-env";
import { CLI_VERSION } from "./shared";

/**
 * What the runner needs to know about an agent that is not a session
 * capability (see AgentCapabilities in ./agent-adapter). This file is the one
 * place outside an adapter allowed to name agents; `bun run lint:agent-names`
 * rejects agent-name comparisons anywhere else. Callers read a trait, never the
 * executor name. An unknown executor gets the conservative defaults.
 */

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
			requiresWeeklyForecast: true,
		},
		provider: "openai",
		localPreflight: "codex-doctor",
		prefersMachineTools: true,
		versionEnv: "CODEX_VERSION",
		interruptSignal: "SIGINT",
		flagInsertIndex: 2,
		executionFlags: ({ effort, permission, effectivePermission }) => [
			"-c",
			`model_reasoning_effort=${JSON.stringify(effort)}`,
			"-c",
			`sandbox_mode=${JSON.stringify((effectivePermission ?? permission)!.sandbox)}`,
			"-c",
			`approval_policy=${JSON.stringify((effectivePermission ?? permission)!.approval)}`,
			...(permission?.boundary
				? [
						"-c",
						'web_search="disabled"',
						"-c",
						"features.apps=false",
						"-c",
						"features.plugins=false",
						"-c",
						"sandbox_workspace_write.network_access=false",
						"-c",
						"sandbox_workspace_write.writable_roots=[]",
						"-c",
						"sandbox_workspace_write.exclude_slash_tmp=true",
						"-c",
						"sandbox_workspace_write.exclude_tmpdir_env_var=true",
					]
				: []),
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
		executionFlags: ({ effort, permission, effectivePermission }) => [
			"--effort",
			effort!,
			"--permission-mode",
			(effectivePermission ?? permission)!.mode!,
			...(permission?.boundary
				? [
						"--restricted",
						"--safe-mode",
						"--strict-mcp-config",
						"--no-chrome",
						"--permission-prompts",
						"none",
						permission.boundary === "development"
							? "--tools=Read,Glob,Grep,Edit,Write"
							: "--tools=Read,Glob,Grep",
					]
				: []),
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
		runEnv: (checkout) => ({ OPENCODE_DB: openCodeRunDatabase(checkout) }),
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
		probeKind: "hosted",
		tracksProviderLoad: true,
		skipsLocalPreflight: true,
		hostedMultiProvider: true,
		supportsModelOptions: true,
		requiresRepository: true,
		reusesUnstartedSession: true,
		// A held thread registered under an earlier route's model refuses the
		// new route's model on every pass; a fresh thread costs nothing.
		retriesImmutableSessionConflict: true,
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

/**
 * The folder an agent's process starts in. A tedi works through the Mac's
 * tools, not in this process. Bun starts scripts a folder's settings name, so
 * its process stays outside the checkout.
 */
export function agentDirectory(executor: string, repo: string): string {
	return agentTraits(executor).remoteTurn ? dirname(repo) : repo;
}

/** The executor a `--host` value names; Codex when it names none. */
export function executorForHost(host: string | undefined): string {
	return (
		Object.entries(TRAITS).find(
			([, traits]) => traits.hostFlag === host,
		)?.[0] ?? "codex"
	);
}

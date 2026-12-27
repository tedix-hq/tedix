import type { ProxyToolOutput } from "@cloudflare/codemode";
import type { PageToolBroker } from "@tedix/chat-transport/page-tool-broker";
import type { CompiledDirective } from "@tedix/context-core/compiler";
import type { BrainAuditInput } from "@tedix/db/queries/memory-audit";
import type { CallerTrustTier } from "@tedix/mcp-shared/auth/caller-trust";
import type { TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import type {
	CompactionResult,
	TediSessionRepo,
} from "@tedix/tedi-session/session-repo";
import type { AudioAttachment, TurnImagePart } from "@tedix/voice/stt";
import type { Agent } from "agents";
import type { ToolSet } from "ai";
import type { NativeAcpTurnInput } from "./acp-connection";
import type { AdaptiveLearningMode } from "./adaptive-learning";
import type { ArtifactsPushReceipt } from "./artifacts-git";
import type { DoSqlRunner } from "./brain-bridge-do";
import type { BrainDigest } from "./brain/brain-digest-types";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { ChatTurnParams, FacetWorkflowTurnInput } from "./chat-turn-input";
import type {
	ComputerCodeBinding,
	ComputerCodeRouting,
} from "./computer-codemode-routing";
import type { ComputerEnvironmentController } from "./computer-environment";
import type {
	ComputerWorkspaceScope,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import type { CronToolInput } from "./cron-tool-input";
import type { DoCrystallizationStateStore } from "./crystallization-store-do";
import type { RecoverableCodemodeRuntimeHandle } from "./durable-codemode-recovery";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import type { PiTelegram } from "./pi-telegram";
import type { RuntimeConfigCache } from "./runtime-config-cache";
import type { PolicyCronReconcileReceipt } from "./runtime-cron";
import type { RuntimeEventOutbox } from "./runtime-event-outbox";
import type { ActiveTurnBinding, State } from "./runtime-state";
import type { WorkflowImageCleanup } from "./workflow-image-cleanup";
import type { WorkflowImageRef } from "./workflow-image-handoff";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";
import type { WorkstationTurnContext } from "./workstation-turn-context";

type RuntimeAgent = Agent<Cloudflare.Env, State>;

export interface RuntimeRequestHost {
	handlePoppy: (request: Request) => Promise<Response>;
	pageToolBroker: PageToolBroker;
	hintsFromHeaders: (headers: Headers) => {
		slug?: string;
		tediId?: string;
		orgId?: string;
		authSubject?: string;
	};
	ensureIdentity: (hints?: {
		slug?: string;
		tediId?: string;
		orgId?: string;
		authSubject?: string;
	}) => Promise<void>;
	state: State;
	subAgent: RuntimeAgent["subAgent"];
	hasSubAgent: (className: string, name: string) => boolean;
	nativeTelegram: () => Promise<PiTelegram | null>;
	env: Cloudflare.Env;
	browserTakeoverStatus: (
		approvalRequestId: string,
		limit: number,
		viewer?: "operator",
	) => Promise<unknown>;
	browserLoginSession: (action: "status" | "end") => Promise<unknown>;
	runtimeConfigCache: RuntimeConfigCache;
	setState: (state: State) => void;
	cronReconcileDone: boolean;
	reconcilePolicyPackCrons: (options?: {
		forceUpdate?: boolean;
	}) => Promise<PolicyCronReconcileReceipt>;
	resumeChatStream: (request: Request, url: URL) => Response;
	streamChatTurn: (
		input: NativeAcpTurnInput,
		serviceOperationId?: string,
	) => Promise<Response>;
	getMcpRuntime: (skipInitialSync?: boolean) => Promise<AgentMcpRuntime | null>;
	imageCleanupJournal: () => WorkflowImageCleanup;
	isWorkflowRunCanceled: (runId: string) => Promise<boolean>;
	sessionRepo: TediSessionRepo;
	getPlatformClient: () => Promise<HttpPlatformClient | null>;
	acceptRuntimeTurn: (
		runId: string,
		sessionKey: string,
		input: unknown,
		reuseAccepted?: boolean,
	) => Promise<void>;
	assertChatTurnActive: (runId: string | null | undefined) => Promise<void>;
	resolveAttachmentTurn: (
		userText: string,
		attachments: AudioAttachment[] | undefined,
		turn?: { runId: string; sessionKey: string; actingUserId?: string },
	) => Promise<{ content: string; images: TurnImagePart[] }>;
	prepareWorkflowImages: (
		runId: string,
		workflowInstanceId: string,
		images: TurnImagePart[],
		sessionKey: string,
	) => Promise<WorkflowImageRef[]>;
	recordWorkflowDispatch: (
		workflowInstanceId: string,
		ctx: {
			runId: string;
			traceId?: string;
			sessionKey: string;
			userText: string;
			userTs: number;
			workItemId?: string;
			runUntil?: number;
			cron?: WorkflowDispatchContext["cron"];
		},
	) => Promise<boolean>;
	clearWorkflowDispatch: (
		workflowInstanceId: string,
		imageCleanup?: "terminal" | "cancelled",
	) => Promise<void>;
	dispatchAdmittedChatWorkflow: (
		binding: "CHAT_TURN_WORKFLOW",
		params: ChatTurnParams & Pick<FacetWorkflowTurnInput, "operatorConsent">,
		options: { id: string; agentBinding: "TEDI_AGENT" },
	) => Promise<void>;
	name: string;
	reconcileChatWorkflowTerminal: (input: {
		workflowInstanceId: string;
		attempt: number;
		renewal?: boolean;
	}) => Promise<boolean>;
	runDurableChatTurn: (input: {
		noFunds?: boolean;
		sessionKey: string;
		text: string;
		traceId?: string;
		clientRequestId: string;
		attachments?: AudioAttachment[];
		learningMode?: AdaptiveLearningMode;
		callerTrust?: CallerTrustTier;
	}) => Promise<{
		ok: true;
		run_id: string;
		session_key: string;
		assistant: { role: "assistant"; content: string; ts: number } | null;
		pending?: true;
		model_identity?: TediSessionModelIdentity;
	}>;
	getTools: (
		scope?: ComputerWorkspaceScope | null,
		binding?: ActiveTurnBinding | null,
	) => ToolSet;
	recordWorkflowCancellation: (runId: string) => Promise<void>;
	activeTurnAborts: Map<string, AbortController>;
	cascadeCancelFanout: (
		rootRunId: string,
		opts?: { maxDepth?: number; maxTerminations?: number },
	) => Promise<{ terminated: string[] }>;
	ctx: DurableObjectState<{}>;
	dispatchIndependentWorkItem: (item: {
		clientRequestId: string;
		userText: string;
		parentRunId: string;
		parentConversationId: string;
		independent?: boolean;
		objective?: string;
	}) => Promise<{
		dispatched: boolean;
		childRunId?: string;
		sessionKey?: string;
	}>;
	liveWorkItemSlots: Map<string, string>;
	repoCommitDrainTool: (input: {
		approvalRequestId?: string;
		executionLedgerId?: string;
	}) => Promise<unknown>;
	getSqlRunner: () => DoSqlRunner;
	meshInject: (input: {
		target: string;
		sessionKey: string;
		text: string;
		clientRequestId: string;
	}) => Promise<
		| { ok: true; target: string; session_key: string; assistant: unknown }
		| { ok: false; error: string; status: number }
	>;
	landVoiceRecap: (input: {
		sessionKey: string;
		recap: string;
		clientRequestId: string;
	}) => Promise<{ ok: true; session_key: string; run_id: string }>;
	readMessagesForSession: (
		sessionKey: string,
		limit?: number,
	) => Promise<{
		session_key: string;
		messages: {
			role: "system" | "user" | "assistant" | "tool" | "runtime";
			content: string;
			text: string;
			ts: number;
			timestamp: number;
		}[];
	}>;
	computerWorkspace: (scope: ComputerWorkspaceScope) => ScopedComputerWorkspace;
	runDurableCode: (
		input: { code: string },
		scope: ComputerWorkspaceScope,
		binding: ActiveTurnBinding | null,
	) => Promise<ProxyToolOutput>;
	searchDurableCode: (
		query: string,
		scope: ComputerWorkspaceScope,
	) => Promise<unknown>;
	describeDurableCode: (
		target: string,
		scope: ComputerWorkspaceScope,
	) => Promise<unknown>;
	getDurableCodeExecution: (
		executionId: string,
		expectedScope?: ComputerWorkspaceScope,
	) => Promise<unknown>;
	listDurableCodeExecutions: (
		limit: number,
		scope: ComputerWorkspaceScope,
	) => Promise<unknown[]>;
	approveDurableCodeExecution: (
		executionId: string,
	) => Promise<ProxyToolOutput>;
	rejectDurableCodeExecution: (
		executionId: string,
		seq: number,
	) => Promise<{ ok: boolean; execution_id: string; seq: number }>;
	rollbackDurableCodeExecution: (
		executionId: string,
	) => Promise<{ ok: true; execution_id: string }>;
	computerCodeRouting: ComputerCodeRouting;
	getDurableCodemodeRuntime: (
		scope: ComputerCodeBinding,
	) => Promise<RecoverableCodemodeRuntimeHandle>;
	brainAuditTool: (input: BrainAuditInput) => Promise<unknown>;
	readConversationForSession: (sessionKey: string) => Promise<{
		session_key: string;
		title: string;
		messageCount: number;
		messages: {
			role: "system" | "user" | "assistant" | "tool" | "runtime";
			content: string;
			text: string;
			ts: number;
			timestamp: number;
		}[];
	}>;
	readConversationSummaryForSession: (sessionKey: string) => Promise<{
		session_key: string;
		title: string;
		messageCount: number;
		updatedAt: number | null;
	}>;
	cronTool: (
		input: CronToolInput,
		boundSessionKey?: string,
		scheduledBy?: string,
	) => Promise<unknown>;
	repoCommitProposeTool: (
		input: {
			branch: string;
			message: string;
			paths: string[];
			deletePaths?: string[];
			baseRef?: string;
			openPr?: boolean;
			prBase?: string;
		},
		computer: {
			turnContext: WorkstationTurnContext | null;
			workspace: Pick<ScopedComputerWorkspace["workspace"], "readFile">;
			readRepoGit: (
				argv: string[],
			) => Promise<{ stdout: string; exitCode: number }>;
		},
	) => Promise<unknown>;
	computerEnvironment: (
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	) => ComputerEnvironmentController;
	repoCommitStatusTool: (input: {
		approvalRequestId?: string;
		executionLedgerId?: string;
	}) => Promise<unknown>;
	listArtifactFilesTool: (input: {
		prefix?: string;
		limit?: number;
	}) => Promise<unknown>;
	readArtifactFileTool: (input: {
		path?: string;
		maxChars?: number;
		evaluationInstructions?: boolean;
	}) => Promise<unknown>;
	readOwnedRuntimeWorkflow: (runId: string) => Promise<unknown>;
	writeArtifactFileTool: (
		input: { path?: string; content?: string; message?: string },
		runId: string | null | undefined,
	) => Promise<unknown>;
	workstationAiTool: (
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	) => ToolSet;
	drainPendingCodemodeExecutions: () => Promise<void>;
	proposeCodemodeExecuteApproval: (input: {
		approvalRequestId: string;
		executionId: string;
		sessionKey: string;
		codeHash: string;
		conversationId: string;
		executionMode?: "session_replay" | "durable_call";
		homeRunId?: string;
		childRunId?: string;
		pendingSeq?: number;
		connector?: string;
		method?: string;
		repairAttempt?: number;
	}) => Promise<string | null>;
	onDailyLogFlush: (
		admittedRunId?: string,
	) => Promise<ArtifactsPushReceipt | null>;
	dynamicAgents: RuntimeAgent["dynamicAgents"];
	ensureBrainDigestLoaded: () => Promise<void>;
	brainDigest: BrainDigest | null;
	ensureDirectivesLoaded: () => Promise<void>;
	compiledDirectives: CompiledDirective[];
	prepareCompaction: (
		sessionKey: string,
		opts?: { keepRecentTokens?: number },
	) => Promise<string>;
	runCompaction: (
		sessionKey: string,
		opts?: { keepRecentTokens?: number },
		acceptedOperationId?: string,
	) => Promise<CompactionResult | null>;
	agentMemoryProfile: () => Promise<AgentMemoryProfile | null>;
	listSchedules: RuntimeAgent["listSchedules"];
	eventOutbox: RuntimeEventOutbox;
	getCrystallizationStore: () => DoCrystallizationStateStore;
	activeTurnBinding: ActiveTurnBinding | null;
	directivesLoaded: boolean;
	r2SqlEnv: () => {
		accountId: string;
		table: string;
		token: string | undefined;
		warehouse: string | undefined;
	};
	cancelSchedule: RuntimeAgent["cancelSchedule"];
	dequeueAllByCallback: RuntimeAgent["dequeueAllByCallback"];
	dequeueAll: RuntimeAgent["dequeueAll"];
	TELEGRAM_WEBHOOK_PATH: "/webhooks/telegram";
	unknownRecord: (value: unknown) => Record<string, unknown> | null;
	identityValue: (value: string | null | undefined) => string | undefined;
}

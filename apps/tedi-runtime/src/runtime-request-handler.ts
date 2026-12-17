import { releaseOnExit } from "./rpc-lifetime";
import type { CronToolInput } from "./cron-tool-input";
import { targetsInternalRoute } from "./internal-route";
import { syncPersonalityFiles } from "./identity-provisioning";
import type { PolicyCronReconcileReceipt } from "./runtime-cron";
import { type ProxyToolOutput } from "@cloudflare/codemode";
import { type CompiledDirective } from "@tedix/context-core/compiler";
import { type BrainAuditInput } from "@tedix/db/queries/memory-audit";
import { type CallerTrustTier } from "@tedix/mcp-shared/auth/caller-trust";
import {
	DEFAULT_SESSION_KEY,
	type TediSessionModelIdentity,
} from "@tedix/tedi-session/session-harness";
import {
	type CompactionResult,
	TediSessionRepo,
} from "@tedix/tedi-session/session-repo";
import { type AudioAttachment, type TurnImagePart } from "@tedix/voice/stt";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { type ToolSet } from "ai";
import * as z from "zod";
import { type NativeAcpTurnInput } from "./acp-channel";
import { type AdaptiveLearningMode } from "./adaptive-learning";
import { isAdminAuthorized } from "./admin-agent-diag";
import type { ArtifactsPushReceipt } from "./artifacts-git";
import type { DoSqlRunner } from "./brain-bridge-do";
import { type BrainDigest } from "./brain/brain-digest";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { PageToolBroker } from "@tedix/chat-transport/page-tool-broker";
import type { ChatTurnParams } from "./chat-turn-input";
import {
	type ComputerCodeBinding,
	ComputerCodeRouting,
} from "./computer-codemode-routing";
import { ComputerEnvironmentController } from "./computer-environment";
import {
	type ComputerWorkspaceScope,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import { ConversationFacet } from "./conversation-facet";
import { DoCrystallizationStateStore } from "./crystallization-store-do";
import { type FacetWorkflowTurnInput } from "./delegated-work-lease";
import type { AgentTediDO } from "./do";
import type { ActiveTurnBinding, State } from "./runtime-state";
import { type RecoverableCodemodeRuntimeHandle } from "./durable-codemode-recovery";
import { handleEmbeddedTranscriptRequest } from "./embedded-internal-routes";
import { actingMemberForRequest } from "./mcp-authorization";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { PiTelegram } from "./pi-telegram";
import { RuntimeConfigCache } from "./runtime-config-cache";
import { RuntimeEventOutbox } from "./runtime-event-outbox";
import { WorkflowImageCleanup } from "./workflow-image-cleanup";
import { type WorkflowImageRef } from "./workflow-image-handoff";
import { type WorkflowDispatchContext } from "./workflow-start-watchdog";
import { type WorkstationTurnContext } from "./workstation-turn-context";
import { handlePilotRequest } from "./request-pilots";
import {
	streamChat,
	resolvePageTool,
	warmChat,
	steerRun,
} from "./request-internal-chat";
import { injectTurn, injectMeshTurn } from "./request-inject";
import {
	reviewCapabilities,
	cancelDelegatedTurn,
	manageFanoutSlots,
	dispatchFanoutBatch,
} from "./request-fanout";
import {
	authorizeCodeSession,
	drainRepoCommit,
	resumeCodeExecution,
} from "./request-code-sessions";
import { serveMcp } from "./request-mcp";
import {
	readDailyLog,
	flushDailyLog,
	inspectPiRecovery,
	restartAgent,
	readBrainDigest,
	readDirectives,
	resolveDurableCode,
	manageWorkflows,
	forceCompact,
	manageAgentState,
} from "./request-admin";

export interface RuntimeRequestHost {
	handlePoppy: (request: Request) => Promise<Response>;
	sessionObjectivePilotInstance: () => string;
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
	subAgent: AgentTediDO["subAgent"];
	nativeTelegram: () => Promise<PiTelegram | null>;
	env: Cloudflare.Env;
	browserTakeoverStatus: (
		approvalRequestId: string,
		limit: number,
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
	dynamicAgents: AgentTediDO["dynamicAgents"];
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
	listSchedules: AgentTediDO["listSchedules"];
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
	cancelSchedule: AgentTediDO["cancelSchedule"];
	dequeueAllByCallback: AgentTediDO["dequeueAllByCallback"];
	dequeueAll: AgentTediDO["dequeueAll"];
	TELEGRAM_WEBHOOK_PATH: "/webhooks/telegram";
	unknownRecord: (value: unknown) => Record<string, unknown> | null;
	identityValue: (value: string | null | undefined) => string | undefined;
}

async function parseBrowserRequestBody<T>(
	request: Request,
	schema: z.ZodType<T>,
): Promise<{ data: T } | Response> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json(
			{ error: "invalid_json", message: "Request body must be valid JSON." },
			{ status: 400 },
		);
	}
	const input = schema.safeParse(body);
	if (!input.success) {
		return Response.json(
			{ error: "invalid_body", message: z.prettifyError(input.error) },
			{ status: 400 },
		);
	}
	return input;
}

export async function handleRuntimeRequest(
	host: RuntimeRequestHost,
	request: Request,
): Promise<Response> {
	const url = new URL(request.url);
	const pilot = handlePilotRequest(host, request, url);
	if (pilot) return pilot;
	// `/__internal/*` and `/debug/*` are this DO's privileged control surface. The Worker edge
	// refuses an untrusted caller before the DO wakes, but the DO's `fetch` is
	// reachable by anything holding the `TEDI_AGENT` binding and by any later
	// edge rewrite, so the DO checks the hop itself: only a trusted caller
	// stamps the service-binding marker (the edge after its own check, the
	// mesh and voice DO-to-DO calls), and the edge drops it from every
	// untrusted inbound request. Refused before any handler reads identity.
	if (targetsInternalRoute(url) && !isServiceBinding(request.headers)) {
		return Response.json(
			{ error: "Forbidden", message: "Internal route" },
			{ status: 403 },
		);
	}
	const hints = host.hintsFromHeaders(request.headers);
	if (url.pathname === "/__internal/poppy") {
		if (request.method !== "POST") return new Response(null, { status: 405 });
		await host.ensureIdentity(hints);
		return host.handlePoppy(request);
	}
	if (
		url.pathname === "/get-messages" ||
		url.pathname.endsWith("/get-messages")
	) {
		if (request.method !== "GET")
			return new Response("Method Not Allowed", { status: 405 });
		await host.ensureIdentity(hints);
		// The Worker edge authenticates this same Agents route before forwarding.
		if (
			!request.headers.get("X-Tedi-Auth-Subject") ||
			request.headers.get("X-Tedi-Auth-TediId") !== host.state.tediId
		)
			return new Response("Forbidden", { status: 403 });
		const sessionKey =
			url.searchParams.get("sessionKey") ??
			url.searchParams.get("conversationId") ??
			DEFAULT_SESSION_KEY;
		const facet = await host.subAgent(
			ConversationFacet,
			sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_"),
		);
		using _facet = releaseOnExit(facet);
		return Response.json(await facet.historyMessages());
	}
	if (url.pathname === host.TELEGRAM_WEBHOOK_PATH) {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		await host.ensureIdentity(hints);
		const telegram = await host.nativeTelegram();
		return telegram
			? telegram.handleRequest(request)
			: new Response("Not Found", { status: 404 });
	}
	const adminAuthorized = () =>
		isAdminAuthorized({
			request,
			masterKey: (host.env as { SECRETS_MASTER_KEY?: string })
				.SECRETS_MASTER_KEY,
		});
	if (url.pathname === "/__internal/browser/takeover-status") {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		if (!(await adminAuthorized()))
			return new Response("Forbidden", { status: 403 });
		const input = await parseBrowserRequestBody(
			request,
			z.object({ approvalRequestId: z.uuid() }),
		);
		if (input instanceof Response) return input;
		return Response.json(
			await host.browserTakeoverStatus(
				input.data.approvalRequestId,
				host.state.budgets?.browserBudgetDaily ?? 50,
			),
		);
	}
	if (url.pathname === "/__internal/browser/login-session") {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		if (!(await adminAuthorized()))
			return new Response("Forbidden", { status: 403 });
		const input = await parseBrowserRequestBody(
			request,
			z.object({ action: z.enum(["status", "end"]) }),
		);
		if (input instanceof Response) return input;
		return Response.json(await host.browserLoginSession(input.data.action));
	}
	if (url.pathname === "/__internal/config/refresh") {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		const syncPersonality = url.searchParams.get("syncPersonality") === "true";
		if (syncPersonality) {
			if (!hints.tediId || !hints.orgId || !hints.slug)
				return new Response("Missing tedi identity", { status: 400 });
			await syncPersonalityFiles(host.env, {
				tediId: hints.tediId,
				organizationId: hints.orgId,
				slug: hints.slug,
			});
		}
		host.runtimeConfigCache.invalidate();
		host.setState({
			...host.state,
			governanceLoadedAt: 0,
			...(syncPersonality ? { identityLoaded: false } : {}),
		});
		return Response.json({
			ok: true,
			...(syncPersonality ? { personalitySynced: true } : {}),
		});
	}
	if (url.pathname === "/__internal/cron/sync") {
		if (request.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}
		// `ensureIdentity()` normally launches a fire-and-forget reconcile on a
		// fresh DO instance. Suppress that implicit pass here so it cannot race
		// the awaited operator pass against the same schedule ids.
		const reconcileWasDone = host.cronReconcileDone;
		host.cronReconcileDone = true;
		try {
			await host.ensureIdentity(hints);
		} catch (error) {
			host.cronReconcileDone = reconcileWasDone;
			throw error;
		}
		const cronBootstrap = await host.reconcilePolicyPackCrons({
			forceUpdate: url.searchParams.get("forceUpdate") === "true",
		});
		if (!cronBootstrap.ok) host.cronReconcileDone = false;
		return Response.json({ success: cronBootstrap.ok, cronBootstrap });
	}
	if (url.pathname === "/__internal/chat/stream")
		return streamChat(host, request, url, hints);
	if (url.pathname === "/__internal/page-tool/result")
		return resolvePageTool(host, request);
	if (url.pathname === "/__internal/chat/warm") return warmChat(host, request);
	if (url.pathname === "/__internal/steer-run")
		return steerRun(host, request, hints);
	if (url.pathname === "/__internal/inject")
		return injectTurn(host, request, hints);
	if (url.pathname === "/__internal/review-capabilities")
		return reviewCapabilities(host, request, hints);
	if (
		url.pathname === "/__internal/cancel" ||
		url.pathname === "/__internal/cleanup-orphan"
	)
		return cancelDelegatedTurn(host, request, url);
	// ---- Fan-out slots read endpoint -----------------------------------------
	// GET /__internal/fanout-slots?parent_run_id=<id>&limit=<n>
	// Returns live fanoutslot records for a given parentRunId. Only slots still
	// alive in DO storage (queued/running children) are returned; terminal
	// children have had their slots cleared by clearFanoutSlot. Auth: service
	// binding OR X-Tedix-Admin-Token === SECRETS_MASTER_KEY. Flag-gated.
	if (url.pathname === "/__internal/fanout-slots")
		return manageFanoutSlots(host, request, url, adminAuthorized);
	// ---- Work-item fan-out batch endpoint ------------------------------------
	// Accepts N INDEPENDENT items and fans each out as its own CHAT_TURN_WORKFLOW
	// instance (Phase 1). Auth: X-Tedix-Admin-Token === SECRETS_MASTER_KEY OR service
	// binding — same trust model as /__internal/cm-session/* and /__admin/restart.
	// Live-prove trigger: POST /__internal/fanout-batch with:
	//   { "parent_run_id": "<runId>", "items": [
	//       { "client_request_id": "item-1", "text": "task one", "independent": true },
	//       { "client_request_id": "item-2", "text": "task two", "independent": true }
	//   ]}
	// Confirm: `cf workflows instances list CHAT_TURN_WORKFLOW` shows 2 distinct
	// concurrent instance ids; `cf workflows instances get <id>` for each.
	if (url.pathname === "/__internal/fanout-batch")
		return dispatchFanoutBatch(host, request, hints, adminAuthorized);
	// ---- Code Mode session authorization endpoints ---------------------------
	// Operator/kernel pre-authorizes a coding session (sessionKey) for `execute`.
	// Gate: X-Tedix-Admin-Token === SECRETS_MASTER_KEY OR service binding.
	// Mirrors the /__admin/restart trust model.
	if (
		url.pathname === "/__internal/cm-session/authorize" ||
		url.pathname === "/__internal/cm-session/revoke"
	)
		return authorizeCodeSession(host, request, url, adminAuthorized);
	// ---- repo_commit approval drain endpoint ---------------------------------
	// Approval rows live in D1, but repo_commit changesets live in this tedi
	// DO's local ledger. The API approval resolver calls this route after the
	// pending->resolved latch so the DO can commit/abandon exactly once.
	if (url.pathname === "/__internal/repo-commit/drain")
		return drainRepoCommit(host, request, hints, adminAuthorized);
	// ---- Code Mode execution replay authorization ----------------------------
	// Authorize one exact-code replay for a parked execution. The parked code
	// remains in this DO and is never run server-side from this route.
	if (url.pathname === "/__internal/cm-executions/resume")
		return resumeCodeExecution(host, request, adminAuthorized);
	if (url.pathname === "/__internal/mesh/inject")
		return injectMeshTurn(host, request, hints);
	if (url.pathname === "/__internal/voice/consult") {
		// LIVE VOICE CALL consult — the sibling `VoiceCallDO`
		// (`withVoice(Agent)`, holds NO canonical state) calls this for every
		// voice turn AND for the end-of-call recap. The VoiceCallDO does NOT
		// answer locally; it CONSULTS the canonical tedi loop here so ledger,
		// brain, session, and MCP-tool semantics all apply for free — keyed on
		// the SAME conversationId the chat path uses.
		//
		//   mode "turn"  → runs `streamChatTurn` (the SAME path Tedix OS chat uses) and
		//                  returns the assistant text for streaming TTS.
		//   mode "recap" → lands a compact recap session turn via
		//                  `landVoiceRecap` (no LLM call). Mirrors the runtime's
		//                  recap-to-session.
		//
		// Service-binding-only: the VoiceCallDO reaches this through the
		// TEDI_AGENT namespace binding (X-Service-Binding: true).
		// Mirrors the `/hooks/*` internal trust gate; the edge (`index.ts`)
		// never exposes a public `/__internal/*` route.
		if (request.method !== "POST") {
			return new Response("Method Not Allowed", { status: 405 });
		}
		if (!isServiceBinding(request.headers)) {
			return Response.json(
				{ ok: false, error: "Internal route" },
				{ status: 403 },
			);
		}
		await host.ensureIdentity(hints);
		let payload: {
			mode?: "turn" | "recap";
			session_key?: string;
			text?: string;
			recap?: string;
			client_request_id?: string;
		};
		try {
			payload = (await request.json()) as typeof payload;
		} catch {
			return Response.json(
				{ ok: false, error: "invalid_json" },
				{ status: 400 },
			);
		}
		const sessionKey = payload.session_key || DEFAULT_SESSION_KEY;
		const clientRequestId = (payload.client_request_id ?? "").trim();
		if (!clientRequestId) {
			return Response.json(
				{ ok: false, error: "client_request_id is required" },
				{ status: 400 },
			);
		}
		const mode = payload.mode ?? "turn";
		try {
			if (mode === "recap") {
				const recap = (payload.recap ?? payload.text ?? "").trim();
				if (!recap) {
					return Response.json(
						{ ok: false, error: "recap is required" },
						{ status: 400 },
					);
				}
				const result = await host.landVoiceRecap({
					sessionKey,
					recap,
					clientRequestId,
				});
				return Response.json(result);
			}
			const text = (payload.text ?? "").trim();
			if (!text) {
				return Response.json(
					{ ok: false, error: "text is required" },
					{ status: 400 },
				);
			}
			// STREAM the voice turn (SDK best practice): reuse the SAME
			// `streamChatTurn` SSE path the Tedix OS composer uses — same
			// conversationId / session harness / ledger / brain / MCP tools —
			// tagged `voice`. The sibling VoiceCallDO reads this SSE and yields
			// deltas from `onTurn`, so `withVoice` sentence-chunks and synthesizes
			// TTS concurrently instead of waiting for the whole turn. Returns
			// `data: {kind:"delta"|"done"|"error"}` frames.
			return await host.streamChatTurn({
				sessionKey,
				text,
				clientRequestId,
				origin: "voice",
				actingUserId: actingMemberForRequest(request),
			});
		} catch (err) {
			return Response.json(
				{
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				},
				{ status: 500 },
			);
		}
	}
	if (url.pathname === "/__internal/messages/read") {
		return handleEmbeddedTranscriptRequest(request, {
			ensureIdentity: () => host.ensureIdentity(hints),
			readMessagesForSession: (sessionKey, limit) =>
				host.readMessagesForSession(sessionKey, limit),
			defaultSessionKey: DEFAULT_SESSION_KEY,
		});
	}
	// /__internal/inbound-email removed (P9.2) — inbound email now flows via
	// the Agents SDK `routeAgentEmail()` primitive in email-ingress.ts, which
	// invokes `Agent.onEmail()` directly through the DO namespace binding.
	if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/"))
		return serveMcp(host, request, hints);
	if (url.pathname === "/debug/daily-log")
		return readDailyLog(host, url, hints, adminAuthorized);
	if (url.pathname === "/debug/flush-daily-log")
		return flushDailyLog(host, hints, adminAuthorized);
	// Read only an already registered Pi facet; no create/submit/resume path.
	if (url.pathname === "/__admin/pi-recovery")
		return inspectPiRecovery(host, request, url, adminAuthorized);

	// ----- Admin: force a DO restart (reload newly-deployed bundle code) -----
	// A warm DO singleton keeps running the code it was instantiated with;
	// the 5-min cron keeps it warm so it never idle-evicts to pick up a new
	// deploy. `ctx.abort()` forcibly resets the DO so the NEXT request
	// re-instantiates it from the current (newly-deployed) bundle. Same gate
	// as the workflow-control admin routes (token OR service binding).
	if (url.pathname === "/__admin/restart")
		return restartAgent(host, adminAuthorized);
	// ----- Admin: brain-digest inspector -----
	// GET /__admin/brain-digest — returns the exact string serializeBrainDigest
	// produces (what the system prompt sees) plus metadata for quality inspection.
	// Admin token (X-Tedix-Admin-Token === SECRETS_MASTER_KEY)
	// OR service-binding trust.
	if (url.pathname === "/__admin/brain-digest")
		return readBrainDigest(host, adminAuthorized);
	// GET /__admin/directives — the FULL compiled directive bodies (text,
	// strength, evidence counts, provenance hashes). Same admin gate.
	// Added per benchmark-review feedback: prior runs
	// archived only directiveCount, so directive-BODY claims rested on offline
	// corpus re-derivation instead of a committed artifact.
	if (url.pathname === "/__admin/directives")
		return readDirectives(host, adminAuthorized);
	// ----- Admin: resolve a delegated durable Code Mode approval -----
	if (url.pathname === "/__admin/durable-code/resolve")
		return resolveDurableCode(host, request, hints, adminAuthorized);

	// ----- Admin: workflow control (P11.3) -----
	// `/__admin/workflow-list` and `/__admin/workflow-restart` are gated by
	// a shared-secret `X-Tedix-Admin-Token` matching `env.SECRETS_MASTER_KEY`
	// OR a trusted service binding (`isServiceBinding`). The shared-secret path lets a
	// local operator shell (not a service binding) authenticate without a
	// binding hop.
	if (
		url.pathname === "/__admin/workflow-list" ||
		url.pathname === "/__admin/workflow-restart"
	)
		return manageWorkflows(host, request, url, hints, adminAuthorized);

	// ----- Admin: FORCE compaction (proof hook) -----
	// `/__admin/force-compact` (POST) forces a compaction pass on a session
	// REGARDLESS of the keep-recent-token budget, so the observability proof
	// does not require a 20k-token conversation to cross the default threshold.
	// It runs `compactSession` with `keepRecentTokens: 0` (always cuts) through
	// the SAME `runCompaction` seam the queue uses — so the canonical
	// `context.compacted` ledger event is emitted identically. Shares the EXACT
	// operator-only guard (`X-Tedix-Admin-Token` == `SECRETS_MASTER_KEY` OR the
	// service-binding trust shape) used by every other `/__admin/*` route, so it
	// is NOT publicly reachable. The edge (`index.ts`) forwards all `/__admin/*`
	// through unchanged; the gate lives here so the secret never crosses the
	// Worker bundle boundary.
	if (url.pathname === "/__admin/force-compact")
		return forceCompact(host, request, hints, adminAuthorized);
	if (
		url.pathname === "/__admin/agent-diag" ||
		url.pathname === "/__admin/schedules" ||
		url.pathname === "/__admin/schedules/cancel" ||
		url.pathname === "/__admin/schedules/create" ||
		url.pathname === "/__admin/schedules/update" ||
		url.pathname === "/__admin/dequeue" ||
		url.pathname === "/__admin/agent-memory/inspect" ||
		url.pathname === "/__admin/agent-memory/delete-profile"
	)
		return manageAgentState(host, request, url, hints, adminAuthorized);

	if (url.pathname === "/health") {
		return Response.json({
			status: "ok",
			service: "tedi-runtime-do",
			slug: host.state.slug || host.name || null,
			recentTurnCount: host.sessionRepo.listTurns().length,
		});
	}
	return new Response("Not Found", { status: 404 });
}

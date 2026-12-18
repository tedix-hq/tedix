import type {
	WorkspaceGenerateImage,
	WorkspaceSaveImage,
	WorkspaceSavedImage,
} from "@tedix/api-contract/schemas/workspace-image";
import type { ActivityPageInput, ApprovalResult } from "./workspace-rpc";
import { countZeroUsageReplies } from "./event-ledger";
import { readWorkspaceSchemaVersion } from "./workspace-schema";
import { exportMemoryBundle } from "@tedix/agent-governance/memory-transfer";
import type {
	WorkspaceBrief,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import { withWorkspaceCoreStore } from "./core-store";
import { readWorkspaceMemoryPolicy } from "./workspace-memory-policy";
import { isAgentBrowserTurn } from "./workspace-plan";
import { SANDBOX_TIMEOUT_MS } from "./sandbox";
import { admittedBackgroundModel } from "./workspace-turn-models";
import type {
	AgentBrowserChatOperation,
	AgentBrowserChatRuntime,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
	WorkspaceFileUndo,
} from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	WorkspaceDiscardAppDraft,
	WorkspacePublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	AppOperations,
	WorkspaceListAppOperations,
	WorkspaceRunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import type { Message } from "@earendil-works/pi-ai";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type { ChangeRecordQuery } from "./adapters";
import type { WorkspaceChangeInput } from "@tedix/api-contract/schemas/workspace-feed";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import { tenantStoreDefinition } from "@tedix/db/tenant-store/store";
import type {
	ChangeRecord,
	MemoryRevision,
} from "@tedix/agent-governance/types";
import { type ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { AccountService } from "./accounts";
import type { MachineService } from "./machine";
import type { PersonService } from "./person";
import type { ChatDestinationService } from "./chat";
import type { TurnRequest, WorkspaceEnv, WorkspaceScope } from "./env";
import type { ChatImportConfirmInput } from "@tedix/api-contract/schemas/chat-import";
import type { ModelPort } from "./model";
import type { BackgroundModelRoute } from "./model-catalog";
import type { RunnerTurnPort } from "./runner-model";
import type { TurnPlan } from "./workspace-plan";
import type { AgentRunReport } from "./run-report";
import type { AddedMessage, TurnProgress } from "./turn-loop";
import type { ConversationSummary, WireEvent } from "./wire";
import type { FetchFn } from "./web";
import type { CreatedApp } from "./data-port";
import type { WorkspaceUsage } from "./workspace-activity";
import type { TurnRow } from "./workspace-chat-rows";
import type { CodeRunEffects, LoopEvent } from "./workspace-turn-loop";
import { WorkspaceDoPersonRpc } from "./workspace-do-person-rpc";
import { wireWorkspaceDo, type WorkspaceServices } from "./workspace-do-wiring";

export class WorkspaceDO extends WorkspaceDoPersonRpc {
	/** The object's services, built once by `wireWorkspaceDo`. */
	protected readonly svc: WorkspaceServices;

	constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
		super(ctx, env, tenantStoreDefinition);
		this.svc = wireWorkspaceDo(ctx, env, {
			db: this.db as TenantStoreDb,
			bindScope: this.bindScope.bind(this),
			importRowsSync: this.importRowsSync.bind(this),
			turn: this.#turn.bind(this),
			sendTurn: this.sendTurn.bind(this),
			awaitTurn: this.awaitTurn.bind(this),
			cancelTurn: this.cancelTurn.bind(this),
			readChangeRecords: this.readChangeRecords.bind(this),
			readEvents: this.readEvents.bind(this),
			renameConversation: this.renameConversation.bind(this),
			archiveConversation: this.archiveConversation.bind(this),
			deleteConversation: this.deleteConversation.bind(this),
			decideApprovals: this.decideApprovals.bind(this),
			setApprovalMode: this.setApprovalMode.bind(this),
			listConversationTurnIds: this.listConversationTurnIds.bind(this),
			transferOutput: this.transferOutput.bind(this),
			startCodeRun: this.startCodeRun.bind(this),
			endCodeRun: this.endCodeRun.bind(this),
			takeQueuedMessages: this.takeQueuedMessages.bind(this),
			subscribeConversationToWork: this.subscribeConversationToWork.bind(this),
			pushActivity: this.pushActivity.bind(this),
			projectUsage: this.projectUsage.bind(this),
			projectEvent: this.projectEvent.bind(this),
			projectAction: this.projectAction.bind(this),
			projectOutput: this.projectOutput.bind(this),
			refreshModelCatalog: this.refreshModelCatalog.bind(this),
			configuredModels: this.configuredModels.bind(this),
			personChatModelRef: this.personChatModelRef.bind(this),
			webFetch: this.webFetch.bind(this),
			accountService: this.accountService.bind(this),
			machineService: this.machineService.bind(this),
			personService: this.personService.bind(this),
			chatDestinationService: this.chatDestinationService.bind(this),
			workspaceFileAction: this.workspaceFileAction.bind(this),
			publishAppDraft: this.publishAppDraft.bind(this),
			discardAppDraft: this.discardAppDraft.bind(this),
			saveWorkspaceImage: this.saveWorkspaceImage.bind(this),
			generateWorkspaceImage: this.generateWorkspaceImage.bind(this),
			listAppOperations: this.listAppOperations.bind(this),
			runAppOperation: this.runAppOperation.bind(this),
			modelFor: this.modelFor.bind(this),
			titleModelFor: this.titleModelFor.bind(this),
			backgroundModelRoute: this.backgroundModelRoute.bind(this),
			backgroundModel: this.backgroundModel.bind(this),
			runnerTurnPort: this.runnerTurnPort.bind(this),
			codeTimeoutMs: this.codeTimeoutMs.bind(this),
		});
		this.svc.wake();
	}

	/** Internal schema metadata only; no tenant data or scope binding. */
	readOwnSchemaVersion() {
		return {
			objectId: this.ctx.id.toString(),
			...readWorkspaceSchemaVersion(this.svc.store),
			zeroUsageReplies: countZeroUsageReplies(this.svc.store),
		};
	}

	// ------------------------------------------------------------------ RPC

	/**
	 * Start a turn. Returns at once; follow it through the event stream.
	 * While a turn is working in the conversation the message does not start
	 * a second one: it is queued for that turn, which reads it before its next
	 * model call. `turnId` is then the working turn and `queued` is set.
	 */
	async sendTurn(
		scope: WorkspaceScope,
		input: TurnRequest,
		displayText?: string,
	): Promise<{
		turnId: string;
		conversationId: string;
		seq: number;
		queued?: true;
	}> {
		return this.svc.turnIntake.sendTurn(scope, input, displayText);
	}

	async cancelTurn(
		scope: WorkspaceScope,
		turnId: string,
		replyThroughSeq?: number,
	): Promise<boolean> {
		return this.svc.alarm.cancelTurn(scope, turnId, replyThroughSeq);
	}

	/** Called by the Work change signal object for an exact, registered link. */
	deliverConversationWorkChanges(
		link: ConversationWorkLink,
	): Promise<"linked" | "more" | "gone"> {
		return this.svc.conversationWork.deliverConversationWorkChanges(link);
	}

	protected async subscribeConversationToWork(
		link: ConversationWorkLink,
	): Promise<void> {
		const api = this.env.API_SERVICE as unknown as {
			subscribeConversationToWork(link: ConversationWorkLink): Promise<void>;
		};
		await api.subscribeConversationToWork(link);
	}

	/** The API reports on a run started from a conversation here. */
	reportAgentRun(
		scope: WorkspaceScope,
		report: AgentRunReport,
	): Promise<{ turnId: string } | null> {
		return this.svc.runReports.reportAgentRun(scope, report);
	}

	/** Live replay: events after a cursor, one conversation or the whole object. */
	readEvents(
		scope: WorkspaceScope,
		input: {
			conversationId?: string | null;
			after?: number;
			limit?: number;
		} = {},
	): WireEvent[] {
		return this.svc.turnReads.readEvents(scope, input);
	}

	/** History paging for one conversation: the newest events before a cursor. */
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input: { before?: number | null; limit?: number } = {},
	): WireEvent[] {
		return this.svc.turnReads.readLedger(scope, conversationId, input);
	}

	listConversations(scope: WorkspaceScope): ConversationSummary[] {
		this.bindScope(scope);
		return this.svc.conversations.listConversations(
			this.svc.events.usageByConversation(),
		);
	}

	hasConversation(scope: WorkspaceScope, conversationId: string): boolean {
		return this.svc.conversations.hasConversation(scope, conversationId);
	}

	importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	) {
		return this.svc.conversations.importExternalConversation(
			scope,
			userId,
			input,
		);
	}

	listConversationTurnIds(scope: WorkspaceScope, conversationId: string) {
		return this.svc.conversations.listConversationTurnIds(
			scope,
			conversationId,
		);
	}

	readTurn(scope: WorkspaceScope, turnId: string) {
		return this.svc.turnReads.readTurn(scope, turnId);
	}

	async agentBrowserChat(
		scope: WorkspaceScope,
		sessionId: string,
		operation: AgentBrowserChatOperation,
	): ReturnType<AgentBrowserChatRuntime["agentBrowserChat"]> {
		return this.svc.turnReads.agentBrowserChat(scope, sessionId, operation);
	}

	/** Resolve when the turn is no longer running, or after `timeoutMs`. */
	async awaitTurn(scope: WorkspaceScope, turnId: string, timeoutMs: number) {
		return this.svc.turnReads.awaitTurn(scope, turnId, timeoutMs);
	}

	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport> {
		return this.svc.activity.exportChangeRecords(scope, query);
	}

	/** The workspace's memory as a portable bundle; the api checks who may export. */
	exportMemory(scope: WorkspaceScope) {
		this.bindScope(scope);
		return exportMemoryBundle(this.svc.memory);
	}

	async readBrief(
		scope: WorkspaceScope,
		userId?: string,
	): Promise<WorkspaceBrief> {
		this.bindScope(scope);
		const owner =
			userId &&
			(await withWorkspaceCoreStore(this.env, this.ctx, () =>
				this.svc.policy.onlyOpenableBy(scope, userId),
			).catch(() => false));
		if (!owner) return this.svc.memory.brief();
		const policy = await withWorkspaceCoreStore(this.env, this.ctx, () =>
			readWorkspaceMemoryPolicy(this.env, scope),
		);
		return this.svc.memory.brief({ id: userId, policy });
	}

	async setMemoryMode(
		scope: WorkspaceScope,
		userId: string,
		mode: WorkspaceMemoryMode,
	) {
		this.bindScope(scope);
		const allowed = await withWorkspaceCoreStore(this.env, this.ctx, () =>
			this.svc.policy.onlyOpenableBy(scope, userId),
		);
		return allowed ? this.svc.memory.setMemoryMode(mode, userId) : null;
	}

	reviewBriefMemory(
		scope: WorkspaceScope,
		revisionId: string,
		decision: "approve" | "reject",
		userId: string,
	) {
		this.bindScope(scope);
		return this.svc.memory.reviewBrief(revisionId, decision, {
			id: userId,
			kind: "user",
			organizationId: scope.organizationId,
		});
	}

	importMemoryRevisions(scope: WorkspaceScope, revisions: MemoryRevision[]) {
		this.bindScope(scope);
		return this.ctx.storage.transactionSync(() =>
			this.svc.memory.importRevisions(revisions),
		);
	}

	readChangeRecords(
		scope: WorkspaceScope,
		query: ChangeRecordQuery = {},
	): Promise<ChangeRecord[]> {
		return this.svc.activity.readChangeRecords(scope, query);
	}

	/** The inverse of a successful chat file action, in this workspace only. */
	readFileActionUndo(
		scope: WorkspaceScope,
		approvalId: string,
	): WorkspaceFileUndo | undefined {
		this.bindScope(scope);
		return this.svc.store.get<WorkspaceFileUndo>(
			`file-action-undo:${approvalId}`,
		);
	}

	readMessages(
		scope: WorkspaceScope,
		conversationId: string,
		limit = 200,
	): Message[] {
		this.bindScope(scope);
		return this.svc.turnPlanning.history(conversationId, limit);
	}

	decideApproval(
		scope: WorkspaceScope,
		input: {
			approvalId: string;
			decision: "approve" | "deny";
			by: string;
			note?: string;
			/** Also approve what this turn asks for of the same kind, now and later. */
			likeThis?: boolean;
		},
	): Promise<ApprovalResult> {
		return this.svc.approvals.decideApproval(scope, input);
	}

	decideApprovals(
		scope: WorkspaceScope,
		input: {
			approvalIds: string[];
			decision: "approve" | "deny";
			by: string;
			note?: string;
			alwaysAllow?: true;
		},
	): Promise<ApprovalResult[]> {
		return this.svc.approvals.decideApprovals(scope, input);
	}

	takeQueuedMessages(scope: WorkspaceScope, turnId: string): AddedMessage[] {
		return this.svc.queue.takeQueuedMessages(scope, turnId);
	}

	renameConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; title: string },
	): void {
		this.svc.conversations.renameConversation(scope, input);
	}

	archiveConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; archived: boolean },
	): void {
		this.svc.conversations.archiveConversation(scope, input);
	}

	deleteConversation(scope: WorkspaceScope, conversationId: string): void {
		this.svc.conversations.deleteConversation(scope, conversationId);
	}

	callBinding(
		scope: WorkspaceScope,
		input: {
			turnId: string;
			runId: string;
			binding: string;
			method: string;
			args: unknown[];
		},
	): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
		return this.svc.stagedCalls.callBinding(scope, input);
	}

	/** Facet callback: messages a turn running elsewhere has finished. */
	saveTurnProgress(
		scope: WorkspaceScope,
		turnId: string,
		progress: TurnProgress,
	): void {
		this.bindScope(scope);
		const turn = this.#turn(turnId);
		if (!turn || turn.status !== "running") return;
		this.svc.turnRecords.saveProgress(turn.conversation_id, turnId, progress);
	}

	/**
	 * A turn is about to run code: from now on only this run's calls are
	 * accepted for the turn. A turn runs one piece of code at a time.
	 */
	startCodeRun(
		scope: WorkspaceScope,
		turnId: string,
		runId: string,
		supportsImages: boolean,
	): void {
		this.bindScope(scope);
		const turn = this.#turn(turnId);
		if (turn && isAgentBrowserTurn(turn.actor_kind, turn.actor_id))
			throw new Error("This test chat can only write a reply.");
		// A run's report carries the run's own words: it may not act on them.
		if (this.svc.runReports.reportsRun(turnId))
			throw new Error(
				"This reply only reports results: it cannot run code. Write the reply.",
			);
		if (turn?.status === "running")
			this.svc.codeRuns.set(turnId, {
				id: runId,
				supportsImages,
				files: [],
				imageAttachments: [],
			});
	}

	/** The turn stopped waiting for this run: its later calls are refused. */
	async endCodeRun(
		scope: WorkspaceScope,
		turnId: string,
		runId: string,
	): Promise<CodeRunEffects | undefined> {
		this.bindScope(scope);
		const run = this.svc.codeRuns.get(turnId);
		if (run?.id !== runId) return;
		this.svc.codeRuns.delete(turnId);
		return {
			files: await Promise.all(run.files.map((read) => read())),
			imageAttachments: run.imageAttachments,
		};
	}

	/** Facet callback: an event produced while the turn ran elsewhere. */
	appendTurnEvent(
		scope: WorkspaceScope,
		turnId: string,
		event: LoopEvent,
	): void {
		this.bindScope(scope);
		const turn = this.#turn(turnId);
		if (!turn) return;
		this.svc.turnRecords.emitLoopEvent(turn.conversation_id, turnId, event);
	}

	override async fetch(request: Request): Promise<Response> {
		return this.svc.socket.fetch(request);
	}

	override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
		return this.svc.socket.webSocketMessage(ws, message);
	}

	override webSocketClose(
		ws: WebSocket,
		code: number,
		_reason: string,
		wasClean: boolean,
	) {
		return this.svc.socket.webSocketClose(ws, code, _reason, wasClean);
	}

	override webSocketError(_ws: WebSocket, error: unknown) {
		return this.svc.socket.webSocketError(_ws, error);
	}

	override async alarm(alarmInfo?: AlarmInvocationInfo) {
		return this.svc.alarm.alarm(alarmInfo);
	}

	protected pushActivity(scope: WorkspaceScope) {
		return this.svc.activity.pushActivity(scope);
	}

	protected projectUsage(
		scope: WorkspaceScope,
		counts: WorkspaceUsage,
	): Promise<void> {
		return this.svc.activity.projectUsage(scope, counts);
	}

	protected projectEvent(event: WorkspaceChangeInput): Promise<void> {
		return this.svc.activity.projectEvent(event);
	}

	protected projectAction(
		scope: WorkspaceScope,
		record: ChangeRecord,
	): Promise<void> {
		return this.svc.activity.projectAction(scope, record);
	}

	replayActivity(scope: WorkspaceScope, input: ActivityPageInput = {}) {
		return this.svc.activity.replayActivity(scope, input);
	}

	reconcileActivity(scope: WorkspaceScope, input: ActivityPageInput = {}) {
		return this.svc.activity.reconcileActivity(scope, input);
	}

	refreshOutputProjection(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<void> {
		return this.svc.projection.refreshOutputProjection(scope, outputId);
	}

	protected projectOutput(scope: WorkspaceScope, outputId: string) {
		return this.svc.projection.projectOutput(scope, outputId);
	}

	#turn(turnId: string): TurnRow | undefined {
		return this.svc.store.exec<TurnRow>(
			"SELECT * FROM turns WHERE turn_id = ?",
			turnId,
		)[0];
	}

	/** How long a turn waits for one code run; a test shortens it. */
	protected codeTimeoutMs(): number {
		return SANDBOX_TIMEOUT_MS;
	}

	/** Remembers a person's approval mode for one conversation. */
	setApprovalMode(
		scope: WorkspaceScope,
		input: { conversationId: string; userId: string; mode: ApprovalMode },
	) {
		return this.svc.policy.setApprovalMode(scope, input);
	}

	/**
	 * Reread the published model catalog, narrowed to the organization's
	 * enabled providers, at most once a minute.
	 */
	protected refreshModelCatalog(organizationId: string): Promise<void> {
		return this.svc.turnModels.refreshModelCatalog(organizationId);
	}

	protected configuredModels() {
		return this.svc.turnModels.configuredModels();
	}

	/** The default for a person's chat: the organization's choice, else the platform's. */
	protected personChatModelRef(): string | undefined {
		return this.svc.turnModels.personChatModelRef();
	}

	/** Outbound fetch for `web.fetch`; a test subclass serves fixed pages. */
	protected webFetch(): FetchFn | undefined {
		return undefined;
	}

	protected accountService(): AccountService {
		return this.env.API_SERVICE as unknown as AccountService;
	}

	protected machineService(): MachineService {
		return this.env.API_SERVICE as unknown as MachineService;
	}

	protected personService(): PersonService {
		return this.env.API_SERVICE as unknown as PersonService;
	}

	protected chatDestinationService(): ChatDestinationService {
		return this.env.API_SERVICE as unknown as ChatDestinationService;
	}

	protected workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult> {
		const api = this.env.API_SERVICE as unknown as {
			workspaceFileAction(
				input: WorkspaceFileRequest,
			): Promise<WorkspaceFileActionResult>;
		};
		return api.workspaceFileAction(input);
	}

	protected publishAppDraft(
		input: WorkspacePublishAppDraft,
	): Promise<CreatedApp> {
		const api = this.env.API_SERVICE as unknown as {
			publishWorkspaceAppDraft(
				input: WorkspacePublishAppDraft,
			): Promise<CreatedApp>;
		};
		return api.publishWorkspaceAppDraft(input);
	}

	protected async discardAppDraft(
		input: WorkspaceDiscardAppDraft,
	): Promise<void> {
		const api = this.env.API_SERVICE as unknown as {
			discardWorkspaceAppDraft(input: WorkspaceDiscardAppDraft): Promise<void>;
		};
		await api.discardWorkspaceAppDraft(input);
	}

	protected saveWorkspaceImage(
		input: WorkspaceSaveImage,
	): Promise<WorkspaceSavedImage> {
		const api = this.env.API_SERVICE as unknown as {
			saveWorkspaceImage(
				input: WorkspaceSaveImage,
			): Promise<WorkspaceSavedImage>;
		};
		return api.saveWorkspaceImage(input);
	}

	protected generateWorkspaceImage(
		input: WorkspaceGenerateImage,
	): Promise<WorkspaceSavedImage> {
		const api = this.env.API_SERVICE as unknown as {
			generateWorkspaceImage(
				input: WorkspaceGenerateImage,
			): Promise<WorkspaceSavedImage>;
		};
		return api.generateWorkspaceImage(input);
	}

	protected listAppOperations(
		input: WorkspaceListAppOperations,
	): Promise<AppOperations> {
		const api = this.env.API_SERVICE as unknown as {
			listWorkspaceAppOperations(
				input: WorkspaceListAppOperations,
			): Promise<AppOperations>;
		};
		return api.listWorkspaceAppOperations(input);
	}

	protected runAppOperation(
		input: WorkspaceRunAppOperation,
	): Promise<{ result: unknown }> {
		const api = this.env.API_SERVICE as unknown as {
			runWorkspaceAppOperation(
				input: WorkspaceRunAppOperation,
			): Promise<{ result: unknown }>;
		};
		return api.runWorkspaceAppOperation(input);
	}

	/** The model a turn streams from; a test subclass returns a scripted one. */
	protected modelFor(plan: TurnPlan): ModelPort {
		return this.svc.turnModels.modelFor(plan);
	}

	/** The model that names a new conversation; null skips naming. */
	protected titleModelFor(plan: TurnPlan): Promise<ModelPort | null> {
		return this.svc.turnModels.titleModelFor(plan);
	}

	/** The organization's background model; a test subclass supplies its own policy. */
	protected backgroundModelRoute(
		organizationId: string,
	): Promise<BackgroundModelRoute | null> {
		return this.svc.turnModels.backgroundModelRoute(organizationId);
	}

	/** The organization's background model, admitted; a test subclass returns a scripted one. */
	protected backgroundModel(
		plan: TurnPlan,
		route: BackgroundModelRoute,
	): ModelPort {
		return admittedBackgroundModel(this.env, plan, route);
	}

	/** Asks the sender's own computer to answer; a test subclass returns a scripted one. */
	protected runnerTurnPort(plan: TurnPlan): RunnerTurnPort {
		return this.svc.turnModels.runnerTurnPort(plan);
	}
}

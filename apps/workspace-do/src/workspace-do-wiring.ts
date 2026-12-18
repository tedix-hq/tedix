import { createWorkspaceMemoryCuration } from "./workspace-memory-curation";
import type {
	WorkspaceGenerateImage,
	WorkspaceSaveImage,
	WorkspaceSavedImage,
} from "@tedix/api-contract/schemas/workspace-image";
import { createWorkspaceTurnReads } from "./workspace-turn-reads";
import { createWorkspaceAlarm } from "./workspace-alarm";
import { createWorkspaceDataPorts } from "./workspace-data-ports";
import { createWorkspaceBindings } from "./workspace-bindings";
import { createWorkspaceStagedCalls } from "./workspace-staged-calls";
import { createWorkspaceApprovals } from "./workspace-approvals";
import type {
	HandOff,
	TurnPolicy,
	WorkspaceCodeRun,
} from "./workspace-binding-call";
import { createWorkspaceConversationMove } from "./workspace-conversation-move";
import { createWorkspaceConversations } from "./workspace-conversations";
import { createWorkspaceConversationWork } from "./workspace-conversation-work";
import { createWorkspaceRunReports } from "./workspace-run-reports";
import {
	assertWorkspaceGuestTedi,
	workspaceSessionAccess,
} from "./session-access";
import { createWorkspaceChatSchedules } from "./workspace-chat-schedules";
import { createWorkspaceOwnerStorePilots } from "./workspace-owner-store-pilots";
import { createWorkspaceOutputQuery } from "./workspace-output-query";
import { createWorkspaceMessageQueue } from "./workspace-message-queue";
import { createWorkspaceTurnIntake } from "./workspace-turn-intake";
import { createWorkspaceExplicitTask } from "./workspace-explicit-task";
import { createWorkspaceOutputProjection } from "./workspace-output-projection";
import {
	createWorkspaceActivity,
	type WorkspaceUsage,
} from "./workspace-activity";
import type { TurnRow } from "./workspace-chat-rows";
import { createWorkspacePersonChats } from "./workspace-person-chats";
import { createWorkspaceOutputTransfers } from "./workspace-output-transfers";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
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
import { migrateWorkspaceSchema } from "./workspace-schema";
import type { WorkspaceChangeInput } from "@tedix/api-contract/schemas/workspace-feed";
import { trackWorkspaceWaitUntil } from "./core-store";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	type TenantStoreImportBatch,
	type TenantStoreImportResult,
} from "@tedix/db/tenant-store/store";
import { conversationParticipants } from "./person-chats";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import { SqlAccountabilityAdapter, SqlComplianceAdapter } from "./adapters";
import { StagedChanges } from "./staged-changes";
import { type AccountService } from "./accounts";
import type { MachineService } from "./machine";
import type { PersonService } from "./person";
import type { ChatDestinationService } from "./chat";
import { type TediGuestService } from "./tedi";
import {
	type GuestBrowserViewer,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { SqlMemoryAdapter } from "./memory-adapter";
import type { CreatedApp } from "./data-port";
import { type FetchFn } from "./web";
import { type WorkspaceImageAttachment } from "./attachments";
import { SqlEventLedger } from "./event-ledger";
import { SqlActivityRecords } from "./activity-records";
import type {
	ActorKind,
	TurnRequest,
	WorkspaceEnv,
	WorkspaceScope,
} from "./env";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { ModelPort } from "./model";
import type { BackgroundModelRoute } from "./model-catalog";
import type { WorkspaceStorage } from "./runtime";
import { COMPATIBILITY_DATE, createLoaderSandbox } from "./sandbox";
import type { WaitingApproval, WireControlFrame } from "./wire";
import { createWorkspaceSocket } from "./workspace-socket";
import {
	type GuestProfile,
	createWorkspaceTurnPolicy,
} from "./workspace-turn-policy";
import { type TurnPlan, createWorkspacePlan } from "./workspace-plan";
import { createWorkspaceTurnExecution } from "./workspace-turn-execute";
import { createWorkspaceTurnModels } from "./workspace-turn-models";
import { createWorkspaceTurnRecords } from "./workspace-turn-records";
import { WorkspaceOutputAdmin } from "./workspace-output-admin";
import { createFollowFile } from "./workspace-follow-file";
import { createViewAppSlug } from "./workspace-view-app";
import type { WorkspaceDO } from "./do";

export const KEEPALIVE_MS = 60_000;

/** Thin `WorkspaceStorage` over the object's synchronous SQLite and KV. */
export function sqlStorage(storage: DurableObjectStorage): WorkspaceStorage {
	return {
		exec<T>(sql: string, ...params: unknown[]) {
			return storage.sql
				.exec(sql, ...(params as SqlStorageValue[]))
				.toArray() as T[];
		},
		run(sql: string, ...params: unknown[]) {
			storage.sql.exec(sql, ...(params as SqlStorageValue[]));
		},
		get<T>(key: string) {
			return storage.kv.get<T>(key);
		},
		put<T>(key: string, value: T) {
			storage.kv.put(key, value);
		},
		delete(key: string) {
			storage.kv.delete(key);
		},
		deleteKeysWithPrefix(prefix: string) {
			for (const [key] of storage.kv.list({ prefix })) storage.kv.delete(key);
		},
	};
}

/**
 * The class members the wiring calls. Public methods come from the class;
 * protected ones are passed bound so a subclass override still takes effect.
 */
export type WorkspaceDoHost = Pick<
	WorkspaceDO,
	| "sendTurn"
	| "awaitTurn"
	| "cancelTurn"
	| "readChangeRecords"
	| "readEvents"
	| "renameConversation"
	| "archiveConversation"
	| "deleteConversation"
	| "decideApprovals"
	| "setApprovalMode"
	| "listConversationTurnIds"
	| "transferOutput"
	| "startCodeRun"
	| "endCodeRun"
	| "takeQueuedMessages"
> & {
	db: TenantStoreDb;
	bindScope(scope: WorkspaceScope): unknown;
	importRowsSync(
		scope: WorkspaceScope,
		batch: TenantStoreImportBatch,
	): TenantStoreImportResult;
	turn(turnId: string): TurnRow | undefined;
	subscribeConversationToWork(link: ConversationWorkLink): Promise<void>;
	pushActivity(scope: WorkspaceScope): Promise<{
		workspaces: number;
		notified: number;
		retryAt?: number;
	}>;
	projectUsage(scope: WorkspaceScope, counts: WorkspaceUsage): Promise<void>;
	projectEvent(event: WorkspaceChangeInput): Promise<void>;
	projectAction(scope: WorkspaceScope, record: ChangeRecord): Promise<void>;
	projectOutput(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<boolean | undefined>;
	refreshModelCatalog(organizationId: string): Promise<void>;
	configuredModels: ReturnType<
		typeof createWorkspaceTurnModels
	>["configuredModels"];
	personChatModelRef(): string | undefined;
	webFetch(): FetchFn | undefined;
	accountService(): AccountService;
	machineService(): MachineService;
	personService(): PersonService;
	chatDestinationService(): ChatDestinationService;
	workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult>;
	publishAppDraft(input: WorkspacePublishAppDraft): Promise<CreatedApp>;
	discardAppDraft(input: WorkspaceDiscardAppDraft): Promise<void>;
	saveWorkspaceImage(input: WorkspaceSaveImage): Promise<WorkspaceSavedImage>;
	generateWorkspaceImage(
		input: WorkspaceGenerateImage,
	): Promise<WorkspaceSavedImage>;
	listAppOperations(input: WorkspaceListAppOperations): Promise<AppOperations>;
	runAppOperation(
		input: WorkspaceRunAppOperation,
	): Promise<{ result: unknown }>;
	modelFor: ReturnType<typeof createWorkspaceTurnModels>["modelFor"];
	titleModelFor: ReturnType<typeof createWorkspaceTurnModels>["titleModelFor"];
	backgroundModelRoute: ReturnType<
		typeof createWorkspaceTurnModels
	>["backgroundModelRoute"];
	backgroundModel(plan: TurnPlan, route: BackgroundModelRoute): ModelPort;
	runnerTurnPort: ReturnType<
		typeof createWorkspaceTurnModels
	>["runnerTurnPort"];
	codeTimeoutMs(): number;
};

export type WorkspaceServices = ReturnType<typeof wireWorkspaceDo>;

/**
 * Builds the object's services in the order the class always used: modules
 * that point at a later one reach it through a function, so it runs at call
 * time. Waking the object is a separate step, after the class holds these.
 */
export function wireWorkspaceDo(
	ctx: DurableObjectState,
	env: WorkspaceEnv,
	host: WorkspaceDoHost,
) {
	const store = sqlStorage(ctx.storage);
	ctx.storage.transactionSync(() => migrateWorkspaceSchema(store));
	const memory = new SqlMemoryAdapter(store);
	const memoryCuration = createWorkspaceMemoryCuration(
		memory,
		env,
		onlyOpenableBy,
	);
	const activityRecords = new SqlActivityRecords(store);
	const sandbox = createLoaderSandbox(env.LOADER, COMPATIBILITY_DATE);
	const running = new Map<string, AbortController>();
	const deciding = new Map<string, Promise<void>>();
	const turnPolicies = new Map<string, TurnPolicy>();
	const guestProfiles = new Map<string, GuestProfile>();
	const stagedReceipts = new Map<string, Map<string, string>>();
	const codeRuns = new Map<string, WorkspaceCodeRun>();
	const viewsShown = new Map<string, number>();
	const toolImagesShown = new Map<string, number>();
	const waiters = new Map<string, Array<() => void>>();
	const viewAppSlug = createViewAppSlug(env);
	let pushSerial: Promise<void> = Promise.resolve();

	function scheduleAlarm(due: number): Promise<void> {
		return ctx.storage.transaction(async (storage) => {
			const alarm = await storage.getAlarm();
			if (alarm === null || alarm > due) await storage.setAlarm(due);
		});
	}

	function diagnostics(more?: () => Partial<WorkspaceLogFields>) {
		const objectId = ctx.id.toString();
		try {
			const turns: Record<string, number> = {};
			for (const row of store.exec<{ status: string; total: number }>(
				"SELECT status, COUNT(*) AS total FROM turns GROUP BY status",
			))
				turns[row.status] = row.total;
			return {
				objectId,
				workspaceId: store.get<WorkspaceScope>("activity-scope")?.workspaceId,
				sockets: ctx.getWebSockets().length,
				turns,
				...more?.(),
			};
		} catch {
			// A line about a failure must not fail on the same storage.
			return { objectId };
		}
	}

	function runningTurnIn(conversationId: string): TurnRow | undefined {
		return store.exec<TurnRow>(
			"SELECT * FROM turns WHERE conversation_id = ? AND status = 'running' LIMIT 1",
			conversationId,
		)[0];
	}

	const events: SqlEventLedger = new SqlEventLedger(store, (event) => {
		activity.recordConversationActivity(event);
		if (
			event.type === "turn.started" ||
			(event.type === "approval.requested" && !event.automatic)
		) {
			const pushDueAt = Date.now() + 1_000;
			if (!store.get<string>("pending-activity-push")) {
				store.put("activity-push-queued-at", Date.now());
				store.put("activity-push-due-at", pushDueAt);
			}
			store.put("pending-activity-push", crypto.randomUUID());
			store.put("activity-push-through-seq", event.seq);
			workspaceLog.info("Workspace activity push scheduled", {
				event: "workspace.activity_push_scheduled",
				latestSeq: event.seq,
				...diagnostics(),
			});
			trackWorkspaceWaitUntil(ctx, scheduleAlarm(pushDueAt));
		}
		// Home lists each participant's chats; they change with these.
		const listed =
			event.type === "turn.started" ||
			event.type === "turn.finished" ||
			event.type === "conversation.updated";
		if (listed)
			personChats.markPersonChats(
				conversationParticipants(store, event.conversationId),
			);
		pushSerial = pushSerial.then(() => socket.push(event));
		trackWorkspaceWaitUntil(ctx, pushSerial);
		// Unread badges and chat notifications read the activity feed. A
		// post, a finished turn and a question go there now instead of
		// waiting for the next keepalive alarm.
		if (
			event.type === "turn.started" ||
			event.type === "turn.finished" ||
			event.type === "approval.requested" ||
			event.type === "agent_run.ended" ||
			event.type === "agent_run.question" ||
			event.type === "reminder.posted"
		)
			trackWorkspaceWaitUntil(ctx, activity.flushActivity());
		else if (listed) personChats.flushPersonChatsSoon();
	});
	const productSha = env.GIT_SHA;
	const ledger = new SqlAccountabilityAdapter(
		store,
		productSha && !/^(unknown|configured-via-private-overlay)$/.test(productSha)
			? { productSha }
			: {},
	);
	const compliance = new SqlComplianceAdapter(store, {
		writesNeedApproval: true,
	});
	const staged = new StagedChanges(store);
	const followFile = createFollowFile(events, running);

	// Wrappers the modules receive before their target exists; each runs at
	// call time, once the service it forwards to has been built.
	function execute(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
		controller: AbortController,
		explicitModelPick = false,
		resumeStep?: number,
	) {
		return turnExecution.execute(
			scope,
			turnId,
			conversationId,
			input,
			controller,
			explicitModelPick,
			resumeStep,
		);
	}
	function control(ws: WebSocket, frame: WireControlFrame) {
		return socket.control(ws, frame);
	}
	function forgetBrowserView(conversationId: string, turnId: string) {
		return socket.forgetBrowserView(conversationId, turnId);
	}
	function browserSocketSession(
		ws: WebSocket,
		senderId: string,
		conversationId: string,
	) {
		return socket.browserSocketSession(ws, senderId, conversationId);
	}
	function browserViewer(
		scope: WorkspaceScope,
		senderId: string,
		turnId: string,
		conversationId: string,
		approvalRequestId?: string,
	): GuestBrowserViewer {
		return socket.browserViewer(
			scope,
			senderId,
			turnId,
			conversationId,
			approvalRequestId,
		);
	}
	function plan(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
	): Promise<TurnPlan> {
		return turnPlanning.plan(scope, turnId, conversationId, input);
	}
	function learnFromTurn(
		scope: WorkspaceScope,
		turnId: string,
		reply: { text: string; model?: string },
	) {
		return turnPlanning.learnFromTurn(scope, turnId, reply);
	}
	function waitingApprovals(): WaitingApproval[] {
		return turnPlanning.waitingApprovals();
	}
	function localChatModels(scope: WorkspaceScope, userId: string) {
		return turnModels.localChatModels(scope, userId);
	}
	function turnPolicy(scope: WorkspaceScope, turnId: string) {
		return policy.turnPolicy(scope, turnId);
	}
	function takeGuestProfile(turnId: string): GuestProfile | undefined {
		return policy.takeGuestProfile(turnId);
	}
	function guestProfile(
		scope: WorkspaceScope,
		tediId: string,
		userText: string,
		actorKind: ActorKind,
		personaOnly: boolean,
	): Promise<GuestProfile> {
		return policy.guestProfile(scope, tediId, userText, actorKind, personaOnly);
	}
	function mayHandOff(turnId: string): boolean {
		return policy.mayHandOff(turnId);
	}
	function handOffTarget(
		scope: WorkspaceScope,
		senderId: string,
		fromTediId: string | null,
		tedi: string,
	): Promise<Omit<HandOff, "note">> {
		return policy.handOffTarget(scope, senderId, fromTediId, tedi);
	}
	function startHandOff(
		scope: WorkspaceScope,
		conversationId: string,
		turnId: string,
		input: TurnRequest,
		handOff: HandOff,
	) {
		return policy.startHandOff(scope, conversationId, turnId, input, handOff);
	}
	function guestTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{ scope: GuestTurnScope; service: TediGuestService } | null> {
		return policy.guestTurn(scope, turnId);
	}
	function guestCatalog(scope: WorkspaceScope, turnId: string) {
		return policy.guestCatalog(scope, turnId);
	}
	function onlyOpenableBy(scope: WorkspaceScope, userId: string) {
		return policy.onlyOpenableBy(scope, userId);
	}
	function pickedApprovalMode(conversationId: string, userId: string) {
		return policy.pickedApprovalMode(conversationId, userId);
	}
	function approvalDefaults(scope: WorkspaceScope, userId: string) {
		return policy.approvalDefaults(scope, userId);
	}
	function sendCommandRules(ws: WebSocket, userId: string) {
		return policy.sendCommandRules(ws, userId);
	}
	function resumeInterruptedTurn(scope: WorkspaceScope, row: TurnRow): boolean {
		return turnExecution.resumeInterruptedTurn(scope, row);
	}

	const dataPorts = createWorkspaceDataPorts({
		env,
		store,
		events,
		staged,
		db: () => host.db,
		turn: host.turn,
		accountService: () => host.accountService(),
		publishAppDraft: (input) => host.publishAppDraft(input),
		discardAppDraft: (input) => host.discardAppDraft(input),
		listAppOperations: (input) => host.listAppOperations(input),
		runAppOperation: (input) => host.runAppOperation(input),
		initializeOutputs: (scope) => outputAdmin.initializeOutputs(scope),
		commitOutput: (scope, outputId, write) =>
			projection.commitOutput(scope, outputId, write),
		writeOutputs: (write) => projection.writeOutputs(write),
	});
	const conversations = createWorkspaceConversations({
		env,
		ctx,
		store,
		events,
		bindScope: host.bindScope.bind(host),
		diagnostics,
		runningTurnIn,
		titleModelFor: (plan) => host.titleModelFor(plan),
		onlyOpenableBy,
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		flushPersonChatsSoon: () => personChats.flushPersonChatsSoon(),
		afterPushes: (work) => {
			pushSerial = pushSerial.then(work);
			trackWorkspaceWaitUntil(ctx, pushSerial);
		},
	});
	const workspace = {
		env,
		ctx,
		store,
		bindScope: host.bindScope.bind(host),
	};
	const chatSchedules = createWorkspaceChatSchedules({
		env,
		ctx,
		store,
		events,
		keepaliveMs: KEEPALIVE_MS,
		bindScope: host.bindScope.bind(host),
		diagnostics,
		runningTurnIn,
		conversationRow: conversations.conversationRow,
		scheduleAlarm,
		sendTurn: host.sendTurn,
	});
	const runReports = createWorkspaceRunReports({
		ctx,
		store,
		events,
		running,
		bindScope: host.bindScope.bind(host),
		diagnostics,
		turn: host.turn,
		runningTurnIn,
		ensureConversation: conversations.ensureConversation,
		hasConversation: conversations.hasConversation,
		assertConversationWritable: conversations.assertConversationWritable,
		machineService: () => host.machineService(),
		canReportCommand: async (scope, actorId, tediId) => {
			const session = {
				scope,
				actorId,
				actorKind: "user" as const,
				scopes: null,
			};
			const access = await workspaceSessionAccess(env, session, true);
			if (access === "unknown")
				throw new Error("Workspace access could not be checked");
			if (access !== "allowed") return false;
			await assertWorkspaceGuestTedi(env, session, tediId ?? undefined);
			return true;
		},
		scheduleAlarm,
		sendTurn: host.sendTurn,
		execute,
		configuredModels: () => host.configuredModels(),
		personChatModelRef: () => host.personChatModelRef(),
	});
	const conversationWork = createWorkspaceConversationWork({
		...workspace,
		events,
		turn: host.turn,
		runningTurnIn,
		conversationRow: conversations.conversationRow,
		onlyOpenableBy,
		tenantDataPort: dataPorts.tenantDataPort,
		scheduleAlarm,
		subscribeConversationToWork: (link) =>
			host.subscribeConversationToWork(link),
		sendTurn: host.sendTurn,
	});
	const projection = createWorkspaceOutputProjection({
		...workspace,
		scheduleAlarm,
		projectOutput: host.projectOutput.bind(host),
		initializeOutputs: (scope) => outputAdmin.initializeOutputs(scope),
		db: host.db,
		staged,
		browserSocketSession,
		turn: host.turn,
		tenantDataPort: dataPorts.tenantDataPort,
		diagnostics,
		control,
		keepaliveMs: KEEPALIVE_MS,
		outputTransfers: () => transfers.outputTransfers(),
		flushActivity: () => activity.flushActivity(),
	});
	const activity = createWorkspaceActivity({
		...workspace,
		activityRecords,
		scheduleAlarm,
		pushActivity: host.pushActivity.bind(host),
		ledger,
		projectAction: host.projectAction.bind(host),
		projectEvent: host.projectEvent.bind(host),
		projectUsage: host.projectUsage.bind(host),
		turn: host.turn,
		queuedMessage: (id) => queue.queuedMessage(id),
		keepaliveMs: KEEPALIVE_MS,
		flushPersonChats: () => personChats.flushPersonChats(),
	});
	const personChats = createWorkspacePersonChats({
		...workspace,
		serializeActivity: activity.serializeActivity,
		conversationTediId: conversations.conversationTediId,
	});
	const outputQuery = createWorkspaceOutputQuery({
		...workspace,
		db: host.db,
		activityRecords,
		projection,
		initializeOutputs: (scope) => outputAdmin.initializeOutputs(scope),
		outputTransfers: () => transfers.outputTransfers(),
	});
	const outputAdmin = new WorkspaceOutputAdmin({
		env,
		ctx,
		store,
		events,
		db: host.db,
		bindScope: host.bindScope.bind(host),
		importRowsSync: host.importRowsSync.bind(host),
		projection,
		outputQuery,
	});
	const ownerStorePilots = createWorkspaceOwnerStorePilots({
		...workspace,
		writeOutputs: projection.writeOutputs,
	});
	const transfers = createWorkspaceOutputTransfers({
		...workspace,
		initializeOutputs: (scope) => outputAdmin.initializeOutputs(scope),
		writeOutputs: projection.writeOutputs,
		db: host.db,
		importRowsSync: host.importRowsSync.bind(host),
		serializeOutput: projection.serializeOutput,
		pendingOutputProjections: projection.pendingOutputProjections,
		scheduleAlarm,
		keepaliveMs: KEEPALIVE_MS,
		published: projection.published,
	});

	const queue = createWorkspaceMessageQueue({
		store,
		events,
		ctx,
		bindScope: host.bindScope.bind(host),
		turn: host.turn,
		runningTurnIn,
		sendTurn: host.sendTurn,
		diagnostics,
	});

	const moves = createWorkspaceConversationMove({
		...workspace,
		running,
		deciding,
		db: host.db,
		diagnostics,
		transferOutput: host.transferOutput.bind(host),
		removeConversation: conversations.removeConversation,
		personChats,
		announceConversation: conversations.announceConversation,
		events,
		conversationTediId: conversations.conversationTediId,
	});

	const approvals = createWorkspaceApprovals({
		...workspace,
		turn: host.turn,
		expireStaged: (...args) => stagedCalls.expireStaged(...args),
		deciding,
		staged,
		queue,
		runningTurnIn,
		stagedReceipts,
		accountService: () => host.accountService(),
		stagedReady: (...args) => stagedCalls.stagedReady(...args),
		turnPolicy,
		machineService: () => host.machineService(),
		compliance,
		events,
		invokeBinding: (...args) => bindingCalls.invokeBinding(...args),
	});

	const stagedCalls = createWorkspaceStagedCalls({
		...workspace,
		turn: host.turn,
		codeRuns,
		invokeBinding: (...args) => bindingCalls.invokeBinding(...args),
		workspaceFileAction: (input) => host.workspaceFileAction(input),
		staged,
		events,
		bindings: (...args) => bindingCalls.bindings(...args),
		queue,
		deciding,
		tenantDataPort: dataPorts.tenantDataPort,
	});

	const bindingCalls = createWorkspaceBindings({
		...workspace,
		dataPort: dataPorts.dataPort,
		turn: host.turn,
		codeRuns,
		events,
		machineService: () => host.machineService(),
		running,
		followFile,
		subscribeCommand: runReports.subscribeCommand,
		combineBackgroundResults: runReports.combineBackgroundResults,
		memory,
		workspaceFileAction: (input) => host.workspaceFileAction(input),
		saveWorkspaceImage: (input) => host.saveWorkspaceImage(input),
		generateWorkspaceImage: (input) => host.generateWorkspaceImage(input),
		linkConversationWork: conversationWork.linkConversationWork,
		turnConnections: dataPorts.turnConnections,
		accountService: () => host.accountService(),
		onlyOpenableBy,
		personService: () => host.personService(),
		guestTurn,
		browserViewer,
		mayHandOff,
		handOffTarget,
		chatDestinationService: () => host.chatDestinationService(),
		scheduleAlarm,
		conversationRow: conversations.conversationRow,
		compliance,
		ledger,
		activity,
		webFetch: () => host.webFetch(),
		viewsShown,
		toolImagesShown,
		viewAppSlug,
		turnPolicy,
		stagedCalls,
		diagnostics,
		knownAppDraft: dataPorts.knownAppDraft,
		approvals,
		keepaliveMs: KEEPALIVE_MS,
	});
	const turnReads = createWorkspaceTurnReads({
		...workspace,
		events,
		queue,
		conversations,
		waiters,
		turn: host.turn,
		sendTurn: host.sendTurn,
		listConversationTurnIds: host.listConversationTurnIds.bind(host),
	});
	const socket = createWorkspaceSocket({
		diagnostics,
		renameConversation: host.renameConversation.bind(host),
		pinConversation: conversations.pinConversation,
		archiveConversation: host.archiveConversation.bind(host),
		deleteConversation: host.deleteConversation.bind(host),
		activity,
		personChats,
		env,
		ctx,
		bindScope: host.bindScope.bind(host),
		store,
		sendTurn: host.sendTurn,
		awaitTurn: host.awaitTurn.bind(host),
		readChangeRecords: host.readChangeRecords.bind(host),
		readEvents: host.readEvents.bind(host),
		conversationRecipientTurn: conversations.conversationRecipientTurn,
		approvals,
		decideApprovals: host.decideApprovals.bind(host),
		sendCommandRules,
		trackWork: conversationWork.trackWork,
		reconcileConversationWork: conversationWork.reconcileConversationWork,
		cancelTurn: host.cancelTurn.bind(host),
		queue,
		runningTurnIn,
		scheduleAlarm,
		projection,
		events,
		withTurnAuthors: turnReads.withTurnAuthors,
		setApprovalMode: host.setApprovalMode.bind(host),
		approvalDefaults,
		localChatModels,
		refreshModelCatalog: (organizationId) =>
			host.refreshModelCatalog(organizationId),
		listConversations: conversations.listConversations,
		waitingApprovals,
		configuredModels: () => host.configuredModels(),
		pickedApprovalMode,
		onlyOpenableBy,
		deciding,
		turn: host.turn,
	});
	const policy = createWorkspaceTurnPolicy({
		env,
		turnPolicies,
		store,
		control,
		ctx,
		bindScope: host.bindScope.bind(host),
		conversationRow: conversations.conversationRow,
		runningTurnIn,
		turn: host.turn,
		events,
		diagnostics,
		guestProfiles,
		sendTurn: host.sendTurn,
	});
	const turnModels = createWorkspaceTurnModels({
		events,
		ctx,
		turn: host.turn,
		env,
		configuredModels: () => host.configuredModels(),
		backgroundModelRoute: (organizationId) =>
			host.backgroundModelRoute(organizationId),
		backgroundModel: (plan, route) => host.backgroundModel(plan, route),
		runnerTurnPort: (plan) => host.runnerTurnPort(plan),
	});
	const turnRecords = createWorkspaceTurnRecords({
		store,
		events,
		ctx,
		turn: host.turn,
	});
	const turnExecution = createWorkspaceTurnExecution({
		store,
		events,
		running,
		diagnostics,
		ctx,
		turn: host.turn,
		env,
		models: turnModels,
		records: turnRecords,
		memoryCuration,
		modelFor: (plan) => host.modelFor(plan),
		plan,
		sandbox,
		startCodeRun: host.startCodeRun.bind(host),
		endCodeRun: host.endCodeRun.bind(host),
		codeTimeoutMs: () => host.codeTimeoutMs(),
		takeQueuedMessages: host.takeQueuedMessages.bind(host),
		approvals,
		showOpenAppDrafts: dataPorts.showOpenAppDrafts,
		nameConversation: conversations.nameConversation,
		learnFromTurn,
		queueRunReportRetry: runReports.queueRunReportRetry,
		forgetBrowserView,
		stagedReceipts,
		codeRuns,
		forgetTurnConnections: dataPorts.forgetTurnConnections,
		viewsShown,
		toolImagesShown,
		turnPolicies,
		waiters,
		startHandOff,
		queue,
		runningTurnIn,
		hasPendingWorkReports: conversationWork.hasPendingWorkReports,
		scheduleAlarm,
	});
	const turnPlanning = createWorkspacePlan({
		env,
		ctx,
		guestTurn,
		events,
		diagnostics,
		store,
		turn: host.turn,
		dataPort: dataPorts.dataPort,
		staged,
		modelCatalogEntries: turnModels.modelCatalogEntries,
		takeGuestProfile,
		guestProfile,
		guestCatalog,
		memory,
		onlyOpenableBy,
		turnPolicy,
	});
	const turnIntake = createWorkspaceTurnIntake({
		...workspace,
		events,
		queue,
		chatSchedules,
		conversations,
		dispatchTask: createWorkspaceExplicitTask({
			env,
			ctx,
			store,
			events,
			conversations,
			turn: host.turn,
			workspace: (scope) => dataPorts.dataPort(scope, "user").workspace(),
			policy: policy.explicitRunPolicy,
			link: conversationWork.linkConversationWork,
			machineService: () => host.machineService(),
		}),
		guestProfiles,
		running,
		keepaliveMs: KEEPALIVE_MS,
		turn: host.turn,
		runningTurnIn,
		defaultAnswerer: policy.defaultAnswerer,
		defaultTediProfile: policy.defaultTediProfile,
		privateTo: policy.privateTo,
		refreshModelCatalog: (organizationId) =>
			host.refreshModelCatalog(organizationId),
		configuredModels: () => host.configuredModels(),
		personChatModelRef: () => host.personChatModelRef(),
		localChatModels,
		dataPort: dataPorts.dataPort,
		continuationPrompt: turnPlanning.continuationPrompt,
		scheduleAlarm,
		execute,
	});
	const alarm = createWorkspaceAlarm({
		...workspace,
		events,
		running,
		codeRuns,
		turnPolicies,
		waiters,
		activity,
		activityRecords,
		chatSchedules,
		conversationWork,
		ledger,
		projection,
		queue,
		runReports,
		transfers,
		keepaliveMs: KEEPALIVE_MS,
		diagnostics,
		forgetBrowserView,
		forgetTurnConnections: dataPorts.forgetTurnConnections,
		showOpenAppDrafts: dataPorts.showOpenAppDrafts,
		scheduleAlarm,
		turn: host.turn,
	});

	/** Re-run or stop turns the object was holding when it went away. */
	function wake(): void {
		const scope = store.get<WorkspaceScope>("activity-scope");
		let interrupted = 0;
		for (const row of store.exec<TurnRow>(
			"SELECT * FROM turns WHERE status = 'running'",
		)) {
			interrupted += 1;
			if (!scope || !resumeInterruptedTurn(scope, row))
				alarm.stopTurn(row, "interrupted", "failed");
		}
		// Repeated wakes with sockets attached and no line after them mean the
		// object is being reset rather than hibernated.
		workspaceLog.info("Workspace object woke", {
			event: "workspace.woke",
			...diagnostics(() => ({ latestSeq: events.latestSeq() })),
			interrupted,
		});
	}

	return {
		store,
		memory,
		activityRecords,
		events,
		ledger,
		compliance,
		staged,
		dataPorts,
		conversations,
		chatSchedules,
		runReports,
		conversationWork,
		projection,
		activity,
		personChats,
		outputQuery,
		outputAdmin,
		ownerStorePilots,
		transfers,
		queue,
		moves,
		approvals,
		stagedCalls,
		bindingCalls,
		socket,
		policy,
		turnReads,
		turnExecution,
		turnModels,
		turnRecords,
		turnPlanning,
		turnIntake,
		alarm,
		running,
		deciding,
		codeRuns,
		viewsShown,
		toolImagesShown,
		stagedReceipts,
		guestProfiles,
		turnPolicies,
		waiters,
		diagnostics,
		runningTurnIn,
		scheduleAlarm,
		wake,
	};
}

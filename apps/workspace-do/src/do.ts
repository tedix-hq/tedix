import { createWorkspaceBindings } from "./workspace-bindings";
import { createWorkspaceStagedCalls } from "./workspace-staged-calls";
import { createWorkspaceApprovals } from "./workspace-approvals";
import type {
	HandOff,
	TurnPolicy,
	WorkspaceCodeRun,
} from "./workspace-binding-call";
import { createWorkspaceConversationMove } from "./workspace-conversation-move";
import {
	createWorkspaceMessageQueue,
	type QueuedRequest,
	queuedReceipt,
} from "./workspace-message-queue";
import { createWorkspaceOutputProjection } from "./workspace-output-projection";
import {
	createWorkspaceActivity,
	type WorkspaceUsage,
} from "./workspace-activity";
import { type TurnRow, respondingTediId } from "./workspace-chat-rows";
import { createWorkspacePersonChats } from "./workspace-person-chats";
import { createWorkspaceOutputTransfers } from "./workspace-output-transfers";
import type { ActivityPageInput, ApprovalResult } from "./workspace-rpc";
import type {
	AgentBrowserChatOperation,
	AgentBrowserChatRuntime,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import {
	TrackWorkDraftSchema,
	type ConversationWorkLink,
	type ConversationWorkCard,
	type TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { readWorkStateChanges } from "@tedix/db/queries/work-items/events";
import {
	conversationWorkReport,
	readConversationWorkCard,
	type WorkReportDetails,
	workLinkKey,
} from "./conversation-work";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
	WorkspaceFileUndo,
} from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	StagedAppDraft,
	WorkspacePublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	AppOperations,
	WorkspaceListAppOperations,
	WorkspaceRunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import {
	checkGadgetExecutionReceiptPilot,
	copyGadgetExecutionBody,
	gadgetExecutionOutputKey,
	gadgetExecutionReceiptPrefix,
	readGadgetExecutionBody,
} from "./gadget-execution-archive";
import { checkGadgetStatePilot } from "./gadget-state-pilot";
import { gadgetStatePrefix } from "./gadget-state";
import {
	migrateWorkspaceSchema,
	readWorkspaceSchemaVersion,
} from "./workspace-schema";
import type {
	ConversationAddress,
	ConversationMetadata,
	ConversationMoveResult,
	ConversationTransfer,
	ConversationTransferRow,
	ConversationTransferTable,
} from "./conversation-transfer";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type { ChangeRecordQuery } from "./adapters";
import type { WorkspaceChangeInput } from "@tedix/api-contract/schemas/workspace-feed";
import type {
	runWorkspaceRecoveryDrill,
	WorkspaceRecoveryDrillPhase,
} from "./workspace-recovery-drill";
import type { Message } from "@earendil-works/pi-ai";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations";
import { listConversationArtifactPins } from "@tedix/db/queries/conversation-artifact-pins";
import { listKernelConversationGrants } from "@tedix/db/queries/kernel-conversation-access";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { listConversationCapabilities } from "@tedix/db/queries/conversation-capabilities";
import { listConversationSessionPolicies } from "@tedix/db/queries/conversation-session-policies";
import {
	dropConversationPolicyProjection,
	storeConversationProjection,
	type ConversationProjection,
} from "./conversation-projection";
import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import { trackWorkspaceWaitUntil, withWorkspaceCoreStore } from "./core-store";
import {
	readCurrentWorkspaceOutput,
	type WorkspaceCurrentOutput,
} from "./app-output-read";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	executeWorkspaceSkillCollaboration,
	importWorkspaceSkillCollaboration,
	purgeWorkspaceSkillCollaboration,
	readWorkspaceSkillCollaborationSource,
	type SkillCollaborationOperation,
	type SkillCollaborationQuery,
	type SkillCollaborationResult,
} from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";
import {
	executeOutputQuery,
	type OutputQuery,
	type OutputQueryResult,
	type OutputTransferResult,
	type DocumentTransfer,
	type DocumentTransferPackage,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import {
	purgeWorkspaceDocuments,
	initializeWorkspaceDirectory,
} from "@tedix/db/queries/durable-sqlite/os-outputs";
import { getScopedOsShareLink } from "@tedix/db/queries/os-shares";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	ensureOsWorkspaceResource,
	findOsWorkspaceTenantResource,
} from "@tedix/db/queries/os-workspaces/resources";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/organization-members";
import { isWorkspaceGuestTediAllowed } from "@tedix/db/queries/os-workspace-access";
import { listWorkspaceOutputIndexCurrent } from "@tedix/db/queries/workspace-feed/read";
import { listWorkspaceFeedLedger } from "@tedix/db/queries/workspace-feed/ledger";
import { getWorkspaceFeedCursor } from "@tedix/db/queries/workspace-feed/projection";
import { FeedOwnerStore, type FeedOwnerReadout } from "./feed-owner-store";
import {
	CalendarOwnerStore,
	type CalendarOwnerReadout,
} from "./calendar-owner-store";
import { listCalendarCoordinators } from "@tedix/db/queries/calendar-coordinator";
import { listWorkspacePersonalResourceDelegations } from "@tedix/db/queries/personal-resource-delegations";
import { unreferencedObjectOutputRevisions } from "@tedix/db/queries/os-workspaces/output-revision-thinning";
import { isLocalChatModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import {
	TenantStore,
	tenantStoreDefinition,
	type TenantStoreImportRow,
} from "@tedix/db/tenant-store/store";
import type {
	PersonalHomeOwner,
	PersonalHomeRows,
} from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
import {
	conversationParticipants,
	type PersonChat,
	type PersonChatsOwner,
	type PersonChatsSnapshot,
} from "./person-chats";
import { WorkspaceChatFocusSchema } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import { SqlAccountabilityAdapter, SqlComplianceAdapter } from "./adapters";
import { type ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import {
	type StagedCapture,
	StagedChanges,
	stagedDataPort,
} from "./staged-changes";
import type { AvailableWorkspaceConnection } from "@tedix/api-contract/schemas/workspace-available-connections";
import { type AccountService } from "./accounts";
import type { MachineService } from "./machine";
import { type RunnerTurnPort } from "./runner-model";
import type { PersonService } from "./person";
import type { ChatDestinationService } from "./chat";
import type { ChatScheduleRow } from "./chat-schedules";
import { type TediGuestService } from "./tedi";
import {
	type GuestBrowserViewer,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { SqlMemoryAdapter } from "./memory-adapter";
import { exportMemoryBundle } from "@tedix/agent-governance/memory-transfer";
import { callFailureText, unsavableTextError } from "./call-failure";
import type { CreatedApp } from "./data-port";
import { type FetchFn, WEB_SCHEMA } from "./web";
import {
	resolveAttachments,
	workspaceImageAttachment,
	workspaceChatUpload,
	type WorkspaceImageAttachment,
} from "./attachments";
import { TenantDataPort } from "./data-port-tenant";
import { notifyOutputRevision } from "@tedix/workspace-feed/output-revision-notice";
import {
	boundedEventText,
	EVENT_INPUT_CHARS,
	SqlEventLedger,
	sumUsageTotals,
} from "./event-ledger";
import { SqlActivityRecords } from "./activity-records";
import type {
	ActorKind,
	TurnRequest,
	WorkspaceEnv,
	WorkspaceScope,
} from "./env";
import {
	type WorkspaceSession,
	workspaceSessionAccess,
	workspaceSessionAllowed,
} from "./session-access";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import { defaultWorkspaceModelId, type ModelPort } from "./model";
import type { WorkspaceStorage } from "./runtime";
import {
	createLoaderSandbox,
	SANDBOX_TIMEOUT_MS,
	validateWorkspaceAppSource,
} from "./sandbox";
import { type AddedMessage, type TurnProgress } from "./turn-loop";
import {
	type AgentRunReport,
	isRunReportOverload,
	RUN_OUTCOME_LINE,
	runEndedNotice,
	runReportPrompt,
} from "./run-report";
import {
	type ClientFrame,
	type ConversationSummary,
	type WaitingApproval,
	stepFailure,
	turnFailure,
	type UsageTotals,
	type WireControlFrame,
	type WireEvent,
	type WireEventBody,
} from "./wire";
import { createWorkspaceSocket } from "./workspace-socket";
import {
	type GuestProfile,
	unavailableDefaultNote,
	createWorkspaceTurnPolicy,
} from "./workspace-turn-policy";
import {
	isAgentBrowserTurn,
	appFocusPrompt,
	type TurnPlan,
	createWorkspacePlan,
} from "./workspace-plan";
import {
	COMPATIBILITY_DATE,
	type LoopEvent,
	type CodeRunEffects,
	createWorkspaceTurnExecution,
} from "./workspace-turn-execute";
const KEEPALIVE_MS = 60_000;
// D1 can refuse requests for the remainder of its ten-second resource window.
const RUN_REPORT_RETRY_MS = 11_000;
const RUN_REPORT_RETRIES_KEY = "run-report-retries";
type StoredWorkLink = ConversationWorkLink & {
	turnId: string;
	cursor: number;
	card: ConversationWorkCard;
	details?: WorkReportDetails;
};

type PendingWorkReport = {
	conversationId: string;
	sourceTurnId: string;
	message: string;
	card: ConversationWorkCard;
};
const TURN_IDLE_TIMEOUT_MS = 15 * 60_000;

// Prefer a person's own message over a handoff, app request or run report.
const CHAT_RECIPIENT_TURN = `SELECT t.turn_id FROM turns t
LEFT JOIN events e ON e.seq = t.first_seq
WHERE t.conversation_id = c.id ORDER BY (
	t.actor_kind = 'user' AND json_extract(e.body, '$.handedFrom') IS NULL
	AND json_extract(e.body, '$.fromAppId') IS NULL
	AND json_extract(e.body, '$.runReport') IS NULL
) DESC, t.started_at DESC, t.first_seq DESC LIMIT 1`;

/** Thin `WorkspaceStorage` over the object's synchronous SQLite and KV. */
function sqlStorage(storage: DurableObjectStorage): WorkspaceStorage {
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

/** A new conversation's name until its first reply names it: the first message. */
function firstMessageTitle(text: string): string {
	return text.replace(/\s+/g, " ").slice(0, 80);
}

const TITLE_PROMPT =
	"Name this conversation in at most six words. Reply with the name only: no quotes, no full stop.";

/** The model's answer as a name of at most six words, or null when it gave none. */
function generatedTitle(answer: string): string | null {
	const line = answer
		.split("\n")
		.map((part) => part.trim())
		.find(Boolean)
		?.replace(/^title:\s*/i, "")
		.replace(/^["'“‘*#\s]+|["'”’*.!\s]+$/g, "");
	const title = (line ?? "")
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 6)
		.join(" ")
		.slice(0, 80);
	return title || null;
}

export class WorkspaceDO extends TenantStore<WorkspaceEnv> {
	readonly #sandbox = createLoaderSandbox(this.env.LOADER, COMPATIBILITY_DATE);
	readonly #store: WorkspaceStorage;
	readonly #memory: SqlMemoryAdapter;
	readonly #events: SqlEventLedger;
	readonly #ledger: SqlAccountabilityAdapter;
	readonly #activityRecords: SqlActivityRecords;
	readonly #compliance: SqlComplianceAdapter;
	/** Each conversation's staged changes; see `staged-changes.ts`. */
	readonly #staged: StagedChanges;
	/**
	 * Decisions still being applied, each resolving when it lands, so a second
	 * decision on the same request can wait and report what the first did.
	 */
	readonly #deciding = new Map<string, Promise<void>>();
	#pushSerial: Promise<void> = Promise.resolve();
	/** What each running turn may do; see `#turnPolicy`. */
	readonly #turnPolicies = new Map<string, TurnPolicy>();
	/** The default tedi's profile, fetched before its turn started. */
	readonly #guestProfiles = new Map<string, GuestProfile>();
	readonly #running = new Map<string, AbortController>();
	/** Applies during a model turn can satisfy a wait it has yet to declare. */
	readonly #stagedReceipts = new Map<string, Map<string, string>>();
	readonly #connectionInventories = new Map<
		string,
		Promise<AvailableWorkspaceConnection[]>
	>();
	/** The code run each running turn is waiting for; no entry between runs. */
	readonly #codeRuns = new Map<string, WorkspaceCodeRun>();
	/** Views each running turn has put in its answer. */
	readonly #viewsShown = new Map<string, number>();
	readonly #toolImagesShown = new Map<string, number>();
	/** The organization's gateway app slug, looked up on its first view. */
	#viewApp: { organizationId: string; slug: string } | null = null;
	readonly #waiters = new Map<string, Array<() => void>>();

	readonly #transfers: ReturnType<typeof createWorkspaceOutputTransfers>;

	readonly #personChats: ReturnType<typeof createWorkspacePersonChats>;

	readonly #activity: ReturnType<typeof createWorkspaceActivity>;

	readonly #projection: ReturnType<typeof createWorkspaceOutputProjection>;

	readonly #queue: ReturnType<typeof createWorkspaceMessageQueue>;

	readonly #moves: ReturnType<typeof createWorkspaceConversationMove>;

	readonly #approvals: ReturnType<typeof createWorkspaceApprovals>;

	readonly #stagedCalls: ReturnType<typeof createWorkspaceStagedCalls>;

	readonly #bindingCalls: ReturnType<typeof createWorkspaceBindings>;

	readonly #socket: ReturnType<typeof createWorkspaceSocket>;
	readonly #policy: ReturnType<typeof createWorkspaceTurnPolicy>;
	readonly #turnPlanning: ReturnType<typeof createWorkspacePlan>;
	readonly #turnExecution: ReturnType<typeof createWorkspaceTurnExecution>;

	constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
		super(ctx, env, tenantStoreDefinition);
		this.#store = sqlStorage(ctx.storage);
		ctx.storage.transactionSync(() => migrateWorkspaceSchema(this.#store));
		this.#memory = new SqlMemoryAdapter(this.#store);
		this.#activityRecords = new SqlActivityRecords(this.#store);
		this.#events = new SqlEventLedger(this.#store, (event) => {
			this.#activity.recordConversationActivity(event);
			if (
				event.type === "turn.started" ||
				(event.type === "approval.requested" && !event.automatic)
			) {
				const pushDueAt = Date.now() + 1_000;
				if (!this.#store.get<string>("pending-activity-push")) {
					this.#store.put("activity-push-queued-at", Date.now());
					this.#store.put("activity-push-due-at", pushDueAt);
				}
				this.#store.put("pending-activity-push", crypto.randomUUID());
				this.#store.put("activity-push-through-seq", event.seq);
				workspaceLog.info("Workspace activity push scheduled", {
					event: "workspace.activity_push_scheduled",
					latestSeq: event.seq,
					...this.#diagnostics(),
				});
				trackWorkspaceWaitUntil(this.ctx, this.#scheduleAlarm(pushDueAt));
			}
			// Home lists each participant's chats; they change with these.
			const listed =
				event.type === "turn.started" ||
				event.type === "turn.finished" ||
				event.type === "conversation.updated";
			if (listed)
				this.#personChats.markPersonChats(
					conversationParticipants(this.#store, event.conversationId),
				);
			this.#pushSerial = this.#pushSerial.then(() => this.#push(event));
			trackWorkspaceWaitUntil(this.ctx, this.#pushSerial);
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
				trackWorkspaceWaitUntil(this.ctx, this.#activity.flushActivity());
			else if (listed) this.#personChats.flushPersonChatsSoon();
		});
		const productSha = this.env.GIT_SHA;
		this.#ledger = new SqlAccountabilityAdapter(
			this.#store,
			productSha &&
				!/^(unknown|configured-via-private-overlay)$/.test(productSha)
				? { productSha }
				: {},
		);
		this.#compliance = new SqlComplianceAdapter(this.#store, {
			writesNeedApproval: true,
		});
		this.#staged = new StagedChanges(this.#store);
		const workspace = {
			env,
			ctx,
			store: this.#store,
			bindScope: this.bindScope.bind(this),
		};
		this.#projection = createWorkspaceOutputProjection({
			...workspace,
			scheduleAlarm: this.#scheduleAlarm.bind(this),
			projectOutput: this.projectOutput.bind(this),
			initializeOutputs: this.#initializeOutputs.bind(this),
			db: this.db as TenantStoreDb,
			staged: this.#staged,
			browserSocketSession: this.#browserSocketSession.bind(this),
			turn: this.#turn.bind(this),
			tenantDataPort: this.#tenantDataPort.bind(this),
			diagnostics: this.#diagnostics.bind(this),
			control: this.#control.bind(this),
			keepaliveMs: KEEPALIVE_MS,
			outputTransfers: () => this.#transfers.outputTransfers(),
			flushActivity: () => this.#activity.flushActivity(),
		});
		this.#activity = createWorkspaceActivity({
			...workspace,
			activityRecords: this.#activityRecords,
			scheduleAlarm: this.#scheduleAlarm.bind(this),
			pushActivity: this.pushActivity.bind(this),
			ledger: this.#ledger,
			projectAction: this.projectAction.bind(this),
			projectEvent: this.projectEvent.bind(this),
			projectUsage: this.projectUsage.bind(this),
			turn: this.#turn.bind(this),
			queuedMessage: (id) => this.#queue.queuedMessage(id),
			keepaliveMs: KEEPALIVE_MS,
			flushPersonChats: () => this.#personChats.flushPersonChats(),
		});
		this.#personChats = createWorkspacePersonChats({
			...workspace,
			serializeActivity: this.#activity.serializeActivity,
			conversationTediId: this.#conversationTediId.bind(this),
		});
		this.#transfers = createWorkspaceOutputTransfers({
			...workspace,
			initializeOutputs: this.#initializeOutputs.bind(this),
			writeOutputs: this.#projection.writeOutputs,
			db: this.db as TenantStoreDb,
			importRowsSync: this.importRowsSync.bind(this),
			serializeOutput: this.#projection.serializeOutput,
			pendingOutputProjections: this.#projection.pendingOutputProjections,
			scheduleAlarm: this.#scheduleAlarm.bind(this),
			keepaliveMs: KEEPALIVE_MS,
			published: this.#projection.published,
		});

		this.#queue = createWorkspaceMessageQueue({
			store: this.#store,
			events: this.#events,
			ctx,
			bindScope: this.bindScope.bind(this),
			turn: this.#turn.bind(this),
			runningTurnIn: this.#runningTurnIn.bind(this),
			sendTurn: this.sendTurn.bind(this),
			diagnostics: this.#diagnostics.bind(this),
		});

		this.#moves = createWorkspaceConversationMove({
			...workspace,
			running: this.#running,
			deciding: this.#deciding,
			db: this.db as TenantStoreDb,
			diagnostics: this.#diagnostics.bind(this),
			transferOutput: this.transferOutput.bind(this),
			removeConversation: this.#removeConversation.bind(this),
			personChats: this.#personChats,
			announceConversation: this.#announceConversation.bind(this),
			events: this.#events,
			conversationTediId: this.#conversationTediId.bind(this),
		});

		this.#approvals = createWorkspaceApprovals({
			...workspace,
			turn: this.#turn.bind(this),
			expireStaged: (...args) => this.#stagedCalls.expireStaged(...args),
			deciding: this.#deciding,
			staged: this.#staged,
			queue: this.#queue,
			runningTurnIn: this.#runningTurnIn.bind(this),
			stagedReceipts: this.#stagedReceipts,
			accountService: this.accountService.bind(this),
			stagedReady: (...args) => this.#stagedCalls.stagedReady(...args),
			turnPolicy: this.#turnPolicy.bind(this),
			machineService: this.machineService.bind(this),
			compliance: this.#compliance,
			events: this.#events,
			invokeBinding: (...args) => this.#bindingCalls.invokeBinding(...args),
		});

		this.#stagedCalls = createWorkspaceStagedCalls({
			...workspace,
			turn: this.#turn.bind(this),
			codeRuns: this.#codeRuns,
			invokeBinding: (...args) => this.#bindingCalls.invokeBinding(...args),
			workspaceFileAction: this.workspaceFileAction.bind(this),
			staged: this.#staged,
			events: this.#events,
			bindings: (...args) => this.#bindingCalls.bindings(...args),
			queue: this.#queue,
			deciding: this.#deciding,
			tenantDataPort: this.#tenantDataPort.bind(this),
		});

		this.#bindingCalls = createWorkspaceBindings({
			...workspace,
			dataPort: this.#dataPort.bind(this),
			turn: this.#turn.bind(this),
			codeRuns: this.#codeRuns,
			events: this.#events,
			machineService: this.machineService.bind(this),
			running: this.#running,
			followFile: this.#followFile.bind(this),
			memory: this.#memory,
			workspaceFileAction: this.workspaceFileAction.bind(this),
			linkConversationWork: this.#linkConversationWork.bind(this),
			turnConnections: this.#turnConnections.bind(this),
			accountService: this.accountService.bind(this),
			onlyOpenableBy: this.#onlyOpenableBy.bind(this),
			personService: this.personService.bind(this),
			guestTurn: this.#guestTurn.bind(this),
			browserViewer: this.#browserViewer.bind(this),
			mayHandOff: this.#mayHandOff.bind(this),
			handOffTarget: this.#handOffTarget.bind(this),
			chatDestinationService: this.chatDestinationService.bind(this),
			scheduleAlarm: this.#scheduleAlarm.bind(this),
			conversationRow: this.#conversationRow.bind(this),
			compliance: this.#compliance,
			ledger: this.#ledger,
			activity: this.#activity,
			webFetch: this.webFetch.bind(this),
			viewsShown: this.#viewsShown,
			toolImagesShown: this.#toolImagesShown,
			viewAppSlug: this.#viewAppSlug.bind(this),
			turnPolicy: this.#turnPolicy.bind(this),
			stagedCalls: this.#stagedCalls,
			diagnostics: this.#diagnostics.bind(this),
			knownAppDraft: this.#knownAppDraft.bind(this),
			approvals: this.#approvals,
			keepaliveMs: KEEPALIVE_MS,
		});
		this.#socket = createWorkspaceSocket({
			diagnostics: this.#diagnostics.bind(this),
			renameConversation: this.renameConversation.bind(this),
			pinConversation: this.#pinConversation.bind(this),
			archiveConversation: this.archiveConversation.bind(this),
			deleteConversation: this.deleteConversation.bind(this),
			activity: this.#activity,
			personChats: this.#personChats,
			env,
			ctx,
			bindScope: this.bindScope.bind(this),
			store: this.#store,
			sendTurn: this.sendTurn.bind(this),
			awaitTurn: this.awaitTurn.bind(this),
			readChangeRecords: this.readChangeRecords.bind(this),
			readEvents: this.readEvents.bind(this),
			conversationRecipientTurn: this.#conversationRecipientTurn.bind(this),
			approvals: this.#approvals,
			decideApprovals: this.decideApprovals.bind(this),
			sendCommandRules: this.#sendCommandRules.bind(this),
			trackWork: this.#trackWork.bind(this),
			cancelTurn: this.cancelTurn.bind(this),
			queue: this.#queue,
			runningTurnIn: this.#runningTurnIn.bind(this),
			scheduleAlarm: this.#scheduleAlarm.bind(this),
			projection: this.#projection,
			events: this.#events,
			withTurnAuthors: this.#withTurnAuthors.bind(this),
			setApprovalMode: this.setApprovalMode.bind(this),
			approvalDefaults: this.#approvalDefaults.bind(this),
			localChatModels: this.#localChatModels.bind(this),
			refreshModelCatalog: this.refreshModelCatalog.bind(this),
			listConversations: this.#listConversations.bind(this),
			waitingApprovals: this.#waitingApprovals.bind(this),
			configuredModels: this.configuredModels.bind(this),
			pickedApprovalMode: this.#pickedApprovalMode.bind(this),
			onlyOpenableBy: this.#onlyOpenableBy.bind(this),
			deciding: this.#deciding,
			turn: this.#turn.bind(this),
		});
		this.#policy = createWorkspaceTurnPolicy({
			env,
			turnPolicies: this.#turnPolicies,
			store: this.#store,
			control: this.#control.bind(this),
			ctx,
			bindScope: this.bindScope.bind(this),
			conversationRow: this.#conversationRow.bind(this),
			runningTurnIn: this.#runningTurnIn.bind(this),
			turn: this.#turn.bind(this),
			events: this.#events,
			diagnostics: this.#diagnostics.bind(this),
			guestProfiles: this.#guestProfiles,
			sendTurn: this.sendTurn.bind(this),
		});
		this.#turnExecution = createWorkspaceTurnExecution({
			store: this.#store,
			events: this.#events,
			running: this.#running,
			diagnostics: this.#diagnostics.bind(this),
			ctx,
			turn: this.#turn.bind(this),
			env,
			configuredModels: this.configuredModels.bind(this),
			modelFor: this.modelFor.bind(this),
			runnerTurnPort: this.runnerTurnPort.bind(this),
			plan: this.#plan.bind(this),
			sandbox: this.#sandbox,
			startCodeRun: this.startCodeRun.bind(this),
			endCodeRun: this.endCodeRun.bind(this),
			codeTimeoutMs: this.codeTimeoutMs.bind(this),
			takeQueuedMessages: this.takeQueuedMessages.bind(this),
			approvals: this.#approvals,
			showOpenAppDrafts: this.#showOpenAppDrafts.bind(this),
			nameConversation: this.#nameConversation.bind(this),
			learnFromTurn: this.#learnFromTurn.bind(this),
			queueRunReportRetry: this.#queueRunReportRetry.bind(this),
			forgetBrowserView: this.#forgetBrowserView.bind(this),
			stagedReceipts: this.#stagedReceipts,
			codeRuns: this.#codeRuns,
			forgetTurnConnections: this.#forgetTurnConnections.bind(this),
			viewsShown: this.#viewsShown,
			toolImagesShown: this.#toolImagesShown,
			turnPolicies: this.#turnPolicies,
			waiters: this.#waiters,
			startHandOff: this.#startHandOff.bind(this),
			queue: this.#queue,
			runningTurnIn: this.#runningTurnIn.bind(this),
			hasPendingWorkReports: this.#hasPendingWorkReports.bind(this),
			scheduleAlarm: this.#scheduleAlarm.bind(this),
		});
		this.#turnPlanning = createWorkspacePlan({
			env,
			ctx,
			guestTurn: this.#guestTurn.bind(this),
			events: this.#events,
			diagnostics: this.#diagnostics.bind(this),
			store: this.#store,
			turn: this.#turn.bind(this),
			dataPort: this.#dataPort.bind(this),
			staged: this.#staged,
			modelCatalogEntries: this.#turnExecution.modelCatalogEntries,
			takeGuestProfile: this.#takeGuestProfile.bind(this),
			guestProfile: this.#guestProfile.bind(this),
			guestCatalog: this.#guestCatalog.bind(this),
			memory: this.#memory,
			turnPolicy: this.#turnPolicy.bind(this),
		});
		const scope = this.#store.get<WorkspaceScope>("activity-scope");
		let interrupted = 0;
		for (const row of this.#store.exec<TurnRow>(
			"SELECT * FROM turns WHERE status = 'running'",
		)) {
			interrupted += 1;
			if (!scope || !this.#resumeInterruptedTurn(scope, row))
				this.#stopTurn(row, "interrupted", "failed");
		}
		// Repeated wakes with sockets attached and no line after them mean the
		// object is being reset rather than hibernated.
		workspaceLog.info("Workspace object woke", {
			event: "workspace.woke",
			...this.#diagnostics(() => ({ latestSeq: this.#events.latestSeq() })),
			interrupted,
		});
	}

	#resumeInterruptedTurn(scope: WorkspaceScope, row: TurnRow): boolean {
		return this.#turnExecution.resumeInterruptedTurn(scope, row);
	}

	/** Internal schema metadata only; no tenant data or scope binding. */
	readOwnSchemaVersion() {
		return {
			objectId: this.ctx.id.toString(),
			...readWorkspaceSchemaVersion(this.#store),
		};
	}

	/** Counts for a diagnostic line; never chat or file content. */
	#diagnostics(more?: () => Partial<WorkspaceLogFields>) {
		const objectId = this.ctx.id.toString();
		try {
			const turns: Record<string, number> = {};
			for (const row of this.#store.exec<{ status: string; total: number }>(
				"SELECT status, COUNT(*) AS total FROM turns GROUP BY status",
			))
				turns[row.status] = row.total;
			return {
				objectId,
				workspaceId:
					this.#store.get<WorkspaceScope>("activity-scope")?.workspaceId,
				sockets: this.ctx.getWebSockets().length,
				turns,
				...more?.(),
			};
		} catch {
			// A line about a failure must not fail on the same storage.
			return { objectId };
		}
	}

	// ------------------------------------------------------------------ RPC

	/** Set when the store's workspace directory was initialized; it then owns its files. */
	#ownsOutputs(): boolean {
		return this.#store.get("output-authority") === "object";
	}

	/**
	 * Local demo only: seed files and fill in missing resource bindings.
	 * A restart keeps edits made in the demo.
	 */
	async seedLocalDemo(
		scope: WorkspaceScope,
		tables: Record<string, TenantStoreImportRow[]>,
	): Promise<{ seeded: boolean }> {
		return withWorkspaceCoreStore(this.env, this.ctx, async () => {
			if (this.env.ENVIRONMENT !== "development")
				throw new Error("Demo seeding runs only in local development");
			this.bindScope(scope);
			const seeded = !this.#ownsOutputs();
			await this.#initializeOutputs(scope);
			const outputIds = (tables.os_outputs ?? []).map((row) => String(row.id));
			await this.#projection.writeOutputs(async () => {
				if (seeded) {
					this.ctx.storage.transactionSync(() => {
						for (const [table, rows] of Object.entries(tables))
							this.importRowsSync(scope, {
								batchId: `local-demo:${table}`,
								table,
								rows,
							});
					});
					for (const outputId of outputIds)
						await this.#projection.markOutputPending(scope, outputId);
				}

				const owner = this.db as TenantStoreDb;
				const core = coreQueryDb(this.env);
				for (const outputId of outputIds) {
					const output = await executeOutputQuery(owner, scope, {
						op: "get",
						outputId,
					});
					if (output?.status !== "active") continue;
					// Keep the D1 seed's resource identity and slot in the store
					// that editor attachment reads.
					const resource = await findOsWorkspaceTenantResource(core, {
						...scope,
						providerId: "tedix",
						resourceType: "output",
						providerResourceId: outputId,
					});
					if (resource) await ensureOsWorkspaceResource(owner, resource);
				}
			});
			if (seeded)
				await this.#projection.serializePublish(() =>
					this.#projection.flushOutputProjections(outputIds),
				);
			return { seeded };
		});
	}

	async rehearseStorageRecovery(
		scope: WorkspaceScope,
		phase: WorkspaceRecoveryDrillPhase,
		agentId: string,
		drillId: string,
	) {
		return withWorkspaceCoreStore(this.env, this.ctx, async () => {
			const { runWorkspaceRecoveryDrill, workspaceRecoveryScope } =
				await import("./workspace-recovery-drill");
			const fixture = await workspaceRecoveryScope(
				scope.organizationId,
				agentId,
				drillId,
			);
			if (scope.workspaceId !== fixture.workspaceId) {
				throw new Error("Recovery drill requires a reserved fixture");
			}
			this.bindScope(scope);
			return runWorkspaceRecoveryDrill({
				ctx: this.ctx,
				db: this.db as TenantStoreDb,
				env: this.env,
				scope,
				phase,
				agentId,
				copyExecution: (id, output) =>
					this.copyGadgetExecutionOutput(scope, id, output),
				readExecution: (id, sha256) =>
					this.readGadgetExecutionOutput(scope, id, sha256),
				readChangeHints: (target, after) => {
					this.bindScope(target);
					return this.#events.changeHints(after);
				},
				replayChangeHints: (expectedHead, hints) =>
					this.#events.replayChangeHints(expectedHead, hints),
				pilotExecutionReceipt: (phase, gadgetId, executionId) =>
					this.#projection.writeOutputs(() =>
						checkGadgetExecutionReceiptPilot({
							storage: this.ctx.storage,
							db: coreQueryDb(this.env),
							bucket: this.env.R2_BUCKET,
							scope,
							phase,
							gadgetId,
							executionId,
							environment: this.env.ENVIRONMENT,
						}),
					),
				pilotGadgetState: (phase, gadgetId) =>
					this.#projection.writeOutputs(() =>
						checkGadgetStatePilot({
							storage: this.ctx.storage,
							scope,
							phase,
							gadgetId,
						}),
					),
				restart: () => this.ctx.abort(),
			});
		});
	}

	async copyGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string,
	) {
		this.bindScope(scope);
		const { sha256, bytes } = await copyGadgetExecutionBody(
			this.env.R2_BUCKET,
			scope,
			executionId,
			output,
		);
		this.#store.put(
			`gadget-execution-output:${executionId}:${sha256}`,
			gadgetExecutionOutputKey(scope, executionId, sha256),
		);
		return {
			executionId,
			sha256,
			bytes,
		};
	}

	async readGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		sha256: string,
	) {
		this.bindScope(scope);
		return readGadgetExecutionBody(
			this.env.R2_BUCKET,
			scope,
			executionId,
			sha256,
		);
	}

	async #initializeOutputs(scope: WorkspaceScope): Promise<void> {
		if (this.#ownsOutputs()) return;
		await this.#projection.serializeOutput(async () => {
			if (this.#ownsOutputs()) return;
			const workspace = await getOsWorkspace(coreQueryDb(this.env), scope);
			if (!workspace) throw new Error("Workspace directory is missing");
			this.ctx.storage.transactionSync(() => {
				initializeWorkspaceDirectory(this.db as TenantStoreDb, workspace);
				this.#store.put("output-authority", "object");
			});
		});
	}

	async workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: WorkspaceScope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>> {
		return withWorkspaceCoreStore<SkillCollaborationResult<K>>(
			this.env,
			this.ctx,
			async () => {
				this.bindScope(scope);
				await this.#initializeOutputs(scope);
				return this.#projection.writeOutputs(async () => {
					const owner = this.db as TenantStoreDb;
					const source = coreQueryDb(this.env);
					const operation = query as SkillCollaborationQuery;
					if (
						operation.operation === "setShareGrants" &&
						operation.grants.length
					) {
						const link = await getScopedOsShareLink(source, operation.params);
						if (
							!link ||
							link.revokedAt ||
							link.disabledAt ||
							link.resourceType !== "gadget" ||
							link.resourceId !== operation.params.gadgetId ||
							link.role !== "use" ||
							link.access !== "anyone_with_link" ||
							link.policyMaxRole === "viewer" ||
							(link.expiresAt && Date.parse(link.expiresAt) <= Date.now())
						)
							throw new Error(
								"Share link is no longer eligible for skill reads",
							);
					}
					const authorityKey = "workspace-skill-collaboration-owner";
					if (this.#store.get(authorityKey))
						return executeWorkspaceSkillCollaboration<K>(owner, scope, query);

					if (
						this.env.WORKSPACE_SKILL_COLLABORATION_PILOT !==
						`${scope.organizationId}/${scope.workspaceId}`
					)
						return executeWorkspaceSkillCollaboration<K>(source, scope, query);

					const snapshot = await readWorkspaceSkillCollaborationSource(
						source,
						scope,
					);
					this.ctx.storage.transactionSync(() => {
						importWorkspaceSkillCollaboration(owner, snapshot);
						this.#store.put(authorityKey, true);
					});
					return executeWorkspaceSkillCollaboration<K>(owner, scope, query);
				});
			},
		);
	}

	async outputQuery<K extends OutputQuery["op"]>(
		scope: WorkspaceScope,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>> {
		return withWorkspaceCoreStore(this.env, this.ctx, async () => {
			this.bindScope(scope);
			await this.#initializeOutputs(scope);
			const operation = query as OutputQuery;
			if (operation.op === "purge")
				return this.#projection.serializeOutput(async () => {
					if (this.#store.get("output-purge-receipt"))
						return undefined as OutputQueryResult<K>;
					if (
						Object.keys(this.#transfers.outputTransfers()).length ||
						["document-transfer-owner:", "incoming-output:"].some(
							(prefix) =>
								Array.from(this.ctx.storage.kv.list({ prefix, limit: 1 }))
									.length > 0,
						)
					)
						throw new Error(
							"Finish document transfers before purging workspace documents",
						);
					// Let a projection already writing to core finish before the caller deletes the index.
					await this.#projection.published();
					this.ctx.storage.transactionSync(() => {
						purgeWorkspaceDocuments(this.db as TenantStoreDb, scope);
						purgeWorkspaceSkillCollaboration(this.db as TenantStoreDb, scope);
						this.#store.delete("pending-output-projections");
						for (const [key] of this.ctx.storage.kv.list({
							prefix: "output-excerpt:",
						}))
							this.#store.delete(key);
						for (const [key] of this.ctx.storage.kv.list({
							prefix: gadgetExecutionReceiptPrefix,
						}))
							this.#store.delete(key);
						for (const [key] of this.ctx.storage.kv.list({
							prefix: gadgetStatePrefix,
						}))
							this.#store.delete(key);
						this.#store.put("output-purge-receipt", true);
					});
					return undefined as OutputQueryResult<K>;
				});
			if (operation.op === "initialize")
				return "object" as OutputQueryResult<K>;
			if (operation.op === "placementPlan")
				return this.#projection.writeOutputs(async () => {
					const key = `document-placement:${operation.planId}`;
					const previous = this.#store.get<DocumentTransfer[]>(key) ?? [];
					if (
						operation.documents.some(
							(document) =>
								document.targetWorkspaceId !== scope.workspaceId ||
								document.sourceWorkspaceId === scope.workspaceId,
						)
					)
						throw new Error("Document placement scope mismatch");
					const documents = [
						...previous,
						...operation.documents.filter(
							(document) =>
								!previous.some((saved) => saved.outputId === document.outputId),
						),
					];
					this.#store.put(key, documents);
					return documents as OutputQueryResult<K>;
				});
			if (operation.op === "resources") {
				const run = () =>
					executeOutputQuery(this.db as TenantStoreDb, scope, query);
				return operation.query.operation === "get" ||
					operation.query.operation === "find"
					? this.#projection.serializeOutput(run)
					: this.#projection.writeOutputs(run);
			}
			if (operation.op === "snapshot" || operation.op === "import")
				throw new Error("Use the output transfer RPC");
			let outputId =
				operation.op === "create"
					? operation.output.id
					: operation.op === "mergeProposal"
						? operation.proposal.documentId
						: operation.op === "revise"
							? operation.params.outputId
							: operation.op === "update" ||
								  operation.op === "delete" ||
								  operation.op === "thin"
								? operation.outputId
								: null;
			if (operation.op === "rebody") {
				const revision = await executeOutputQuery(
					this.db as TenantStoreDb,
					scope,
					{ op: "revision", revisionId: operation.revisionId },
				);
				outputId = revision?.outputId ?? null;
			}
			// The writer knows the body's searchable text; publish it with this save.
			const excerpt =
				operation.op === "create" || operation.op === "revise"
					? operation.excerpt
					: undefined;
			const excerptRevisionId = !excerpt
				? undefined
				: operation.op === "create"
					? operation.revision.id
					: (operation as OutputQuery<"revise">).params.id;
			const write = async () => {
				if (excerptRevisionId)
					this.#store.put(`output-excerpt:${excerptRevisionId}`, excerpt);
				const authorizedQuery: OutputQuery =
					operation.op === "thin"
						? {
								...operation,
								revisionIds: await unreferencedObjectOutputRevisions(
									coreQueryDb(this.env),
									{ ...scope, outputId: operation.outputId },
									operation.revisionIds,
									operation.exportOrigin,
								),
							}
						: operation;
				const result = await executeOutputQuery(
					this.db as TenantStoreDb,
					scope,
					authorizedQuery,
				);
				if (operation.op === "revise") {
					const revised = result as OutputQueryResult<"revise">;
					if (revised.ok)
						return {
							...revised,
							projectionQueued: true,
						} as OutputQueryResult<K>;
				}
				if (operation.op === "update" && result) {
					const row = result as OutputQueryResult<"update">;
					if (row?.currentRevisionId) {
						// This RPC carries no requesting actor; attribute execution to the service.
						this.#activityRecords.append({
							...scope,
							kind: "run",
							id: operation.outputId,
							revision: 1,
							actor: { kind: "service", id: "workspace_object" },
							changeRecordId: crypto.randomUUID(),
							at: row.updatedAt,
							summary: {
								action: {
									resource: "outputs",
									operation:
										operation.patch.status === "archived"
											? "archive"
											: operation.patch.status === "active"
												? "restore"
												: "update_metadata",
									outcome: "applied",
									surface: "workspace_object",
									revisionId: row.currentRevisionId,
								},
							},
						});
					}
				}
				return result as OutputQueryResult<K>;
			};
			const committed = outputId
				? this.#projection.commitOutput(scope, outputId, write)
				: operation.op === "rebody"
					? this.#projection.writeOutputs(write)
					: write();
			if (!excerptRevisionId) return committed;
			// Publishing a revision clears its text. A save that stored no revision
			// under this id is never published, so its text is cleared here.
			const dropUnsavedExcerpt = async () => {
				const saved = await executeOutputQuery(
					this.db as TenantStoreDb,
					scope,
					{
						op: "revision",
						revisionId: excerptRevisionId,
					},
				);
				if (!saved) this.#store.delete(`output-excerpt:${excerptRevisionId}`);
			};
			try {
				const result = await committed;
				if (operation.op === "revise") {
					const revised = result as OutputQueryResult<"revise">;
					if (!revised.ok || revised.revision.id !== excerptRevisionId)
						await dropUnsavedExcerpt();
				}
				return result;
			} catch (error) {
				await dropUnsavedExcerpt();
				throw error;
			}
		});
	}

	/**
	 * A workspace app capability's current-revision read with its stored body
	 * verified and hydrated beside the object, so the app host does not relay
	 * the same composition through the API. Read-only; the caller authorizes.
	 */
	async readCurrentWorkspaceOutput(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<WorkspaceCurrentOutput | undefined> {
		return withWorkspaceCoreStore(this.env, this.ctx, async () => {
			this.bindScope(scope);
			await this.#initializeOutputs(scope);
			return readCurrentWorkspaceOutput(
				{
					tenant: this.db as TenantStoreDb,
					bucket: this.env.R2_BUCKET,
					rebody: (input) =>
						this.outputQuery(scope, { op: "rebody", ...input }),
				},
				scope,
				outputId,
			);
		});
	}

	prepareDocumentTransfer(
		scope: WorkspaceScope,
		transfer: DocumentTransfer,
	): Promise<DocumentTransferPackage> {
		return this.#transfers.prepareDocumentTransfer(scope, transfer);
	}

	importDocumentTransfer(
		scope: WorkspaceScope,
		payload: DocumentTransferPackage,
	) {
		return this.#transfers.importDocumentTransfer(scope, payload);
	}

	confirmDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return this.#transfers.confirmDocumentTransfer(scope, transfer);
	}

	removeDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return this.#transfers.removeDocumentTransfer(scope, transfer);
	}

	transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	): Promise<OutputTransferResult> {
		return this.#transfers.transferOutput(scope, outputId, targetWorkspaceId);
	}

	completeOutputTransfer(
		scope: WorkspaceScope,
		outputId: string,
		transferId: string,
	) {
		return this.#transfers.completeOutputTransfer(scope, outputId, transferId);
	}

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
		return withWorkspaceCoreStore(this.env, this.ctx, async () => {
			this.bindScope(scope);
			const turnId = input.turnId ?? crypto.randomUUID();
			const existing = this.#turn(turnId);
			if (existing) {
				return {
					turnId,
					conversationId: existing.conversation_id,
					seq: existing.first_seq ?? this.#events.latestSeq(),
				};
			}
			const waiting = this.#queue.queuedMessage(turnId);
			if (waiting) return queuedReceipt(waiting);
			// Resolved again when a queued message starts: the setting or the
			// sender's right to the tedi may have changed meanwhile.
			let defaultTedi: { tediId: string; name: string } | null = null;
			let answererNote: string | undefined;
			if (input.defaultTedi) {
				const resolved = await this.#defaultAnswerer(scope, input.actorId);
				if (resolved && "note" in resolved) answererNote = resolved.note;
				else defaultTedi = resolved;
				const { tediId: _picked, ...rest } = input;
				input = defaultTedi ? { ...rest, tediId: defaultTedi.tediId } : rest;
			}
			await this.refreshModelCatalog(scope.organizationId);
			const models = this.configuredModels();
			// A person's chat with a tedi, or in their own private workspace, starts
			// on the administrator's default for a person's chat; so does a run's
			// report to the person who started it.
			const personChat =
				!input.modelId &&
				(Boolean(input.tediId || input.runReport) ||
					(input.actorKind === "user" &&
						(await this.#privateTo(scope, input.actorId))));
			const modelId =
				input.modelId ??
				defaultWorkspaceModelId(
					models,
					personChat ? this.personChatModelRef() : undefined,
				);
			if (!modelId)
				throw new Error("No model is configured for workspace chat");
			const offered = isLocalChatModelId(modelId)
				? input.actorKind === "user" &&
					!input.fromAppId &&
					(await this.#localChatModels(scope, input.actorId)).some(
						(model) => model.id === modelId,
					)
				: models.some((model) => model.id === modelId);
			if (!offered)
				throw new Error("This model is not configured for workspace chat");
			const text = input.text.trim();
			if (!text) throw new Error("A turn needs text");
			const focus =
				input.actorKind === "user" && !input.fromAppId
					? WorkspaceChatFocusSchema.safeParse(input.focus).data
					: undefined;
			input = { ...input, focus };
			const selected = await resolveAttachments(
				this.#dataPort(scope, input.actorKind),
				input.attachments,
				(file, canReadChatUpload) =>
					workspaceImageAttachment(
						this.env.SKILL_ARTIFACTS,
						scope,
						file,
						canReadChatUpload,
					),
				async (resourceId) => {
					const upload = await workspaceChatUpload(
						this.env.SKILL_ARTIFACTS,
						scope,
						resourceId,
					);
					if (!upload) return null;
					if (
						(upload.createdByKind === input.actorKind &&
							upload.createdById === input.actorId) ||
						(input.conversationId &&
							this.#events.hasChatFile(input.conversationId, resourceId))
					)
						return upload;
					return null;
				},
			);
			// Resolving file bodies yields; a retried frame may have admitted this id.
			const admitted = this.#turn(turnId);
			if (admitted)
				return {
					turnId,
					conversationId: admitted.conversation_id,
					seq: admitted.first_seq ?? this.#events.latestSeq(),
				};
			const requeued = this.#queue.queuedMessage(turnId);
			if (requeued) return queuedReceipt(requeued);
			const now = new Date().toISOString();
			this.#store.put("activity-scope", scope);
			const author = {
				authorId: input.actorId,
				authorKind:
					input.actorKind === "tedi" ? ("tedi" as const) : ("person" as const),
				...(input.fromAppId ? { fromAppId: input.fromAppId } : {}),
			};
			const working = input.conversationId
				? this.#runningTurnIn(input.conversationId)
				: undefined;
			const retried = input.retryOfTurnId
				? this.#events.ofTurn(input.retryOfTurnId, "turn.started")[0]
				: undefined;
			const continueOfTurnId =
				input.continueOfTurnId ??
				(retried?.type === "turn.started" &&
				retried.conversationId === input.conversationId &&
				retried.text === text
					? retried.continueOfTurnId
					: undefined);
			const continuation = continueOfTurnId
				? this.#continuationPrompt(input.conversationId, continueOfTurnId)
				: null;
			if (working) {
				if (continuation) throw new Error("A reply is already in progress");
				// A run's report never joins a working turn, which may run code.
				if (input.runReport || input.scheduledTask)
					throw new Error("A turn is already working in this conversation");
				const shown: QueuedRequest["shown"] = {
					text,
					...(displayText ? { displayText } : {}),
					...(focus ? { focus } : {}),
					...(selected.attachments.length
						? { attachments: selected.attachments }
						: {}),
					...author,
				};
				const request: QueuedRequest = {
					input: { ...input, modelId },
					...(selected.images.length
						? { imageAttachments: selected.images }
						: {}),
					...(displayText ? { displayText } : {}),
					shown,
				};
				return queuedReceipt(
					this.#queue.queueMessage(working, turnId, now, {
						actorId: input.actorId,
						actorKind: input.actorKind,
						modelText: text + selected.context + appFocusPrompt(focus),
						request,
					}),
				);
			}
			if (defaultTedi) {
				const profile = await this.#defaultTediProfile(
					scope,
					defaultTedi.tediId,
					text,
					isLocalChatModelId(modelId),
				);
				if (profile) this.#guestProfiles.set(turnId, profile);
				else {
					const { tediId: _default, ...rest } = input;
					input = rest;
					answererNote = unavailableDefaultNote(defaultTedi.name);
				}
				// The profile call yields; a retried frame may have started this id.
				const raced = this.#turn(turnId);
				if (raced) {
					this.#guestProfiles.delete(turnId);
					return {
						turnId,
						conversationId: raced.conversation_id,
						seq: raced.first_seq ?? this.#events.latestSeq(),
					};
				}
			}
			if (
				isAgentBrowserTurn(input.actorKind, input.actorId) &&
				this.#store.get(`agent-browser-chat-deleted:${input.actorId}:${turnId}`)
			)
				throw new Error("This test chat was already deleted");
			if (input.scheduledTask && input.conversationId)
				this.#assertChatTaskPending(input.conversationId, input.scheduledTask);
			if (input.conversationId)
				this.#assertConversationWritable(input.conversationId);
			const conversationId = this.#ensureConversation(
				input.conversationId ?? null,
				text,
				now,
				input.tediId ?? (input.actorKind === "tedi" ? input.actorId : null),
			);
			this.#store.run(
				"INSERT INTO turns (turn_id, conversation_id, started_at, status, actor_id, actor_kind, tedi_id) VALUES (?, ?, ?, 'running', ?, ?, ?)",
				turnId,
				conversationId,
				now,
				input.actorId,
				input.actorKind,
				input.tediId ?? null,
			);
			const startEvent = {
				type: "turn.started" as const,
				...(input.retryOfTurnId ? { retryOfTurnId: input.retryOfTurnId } : {}),
				...(continueOfTurnId ? { continueOfTurnId } : {}),
				turnId,
				text,
				...(displayText ? { displayText } : {}),
				...(focus ? { focus } : {}),
				...(selected.attachments.length
					? { attachments: selected.attachments }
					: {}),
				...author,
				respondingTediId:
					input.tediId ?? (input.actorKind === "tedi" ? input.actorId : null),
				...(answererNote ? { answererNote } : {}),
				...(input.handedFrom ? { handedFrom: input.handedFrom } : {}),
				...(input.runReport ? { runReport: input.runReport } : {}),
			};
			const started = this.#events.append(conversationId, startEvent);
			this.#store.run(
				"UPDATE turns SET first_seq = ? WHERE turn_id = ?",
				started.seq,
				turnId,
			);
			// Decisions made while an earlier turn worked reach the model with
			// this message; the chat shows only what the person wrote.
			const decisions = this.#queue
				.takeDecisionNotes(conversationId)
				.map((note) => `${note.text}\n\n`)
				.join("");
			const controller = new AbortController();
			this.#running.set(turnId, controller);
			await this.#scheduleAlarm(Date.now() + KEEPALIVE_MS);
			// The turn opens its own core scope, so it is not tracked on this
			// request's shorter-lived one.
			this.ctx.waitUntil(
				this.#execute(
					scope,
					turnId,
					conversationId,
					{
						...input,
						modelId,
						text: decisions + (continuation ?? text) + selected.context,
						imageAttachments: selected.images,
					},
					controller,
				),
			);
			return { turnId, conversationId, seq: started.seq };
		});
	}

	async cancelTurn(
		scope: WorkspaceScope,
		turnId: string,
		replyThroughSeq?: number,
	): Promise<boolean> {
		this.bindScope(scope);
		const turn = this.#turn(turnId);
		if (!turn || turn.status !== "running") return false;
		this.#stopTurn(turn, "cancelled by user", "cancelled", replyThroughSeq);
		return true;
	}

	#stopTurn(
		turn: TurnRow,
		reason: string,
		status: "failed" | "cancelled",
		replyThroughSeq?: number,
	) {
		this.#running.get(turn.turn_id)?.abort(new Error(reason));
		const now = new Date().toISOString();
		this.#store.run(
			"UPDATE turns SET status = ?, error = ?, finished_at = ? WHERE turn_id = ? AND status = 'running'",
			status,
			reason,
			now,
			turn.turn_id,
		);
		// Stop also takes back what the agent has not read; the chat puts the
		// text back for the person. A failed turn leaves it for the next turn.
		if (status === "cancelled")
			for (const message of this.#queue.queuedMessages(turn.conversation_id))
				this.#queue.returnQueuedMessage(message);
		this.#showOpenAppDrafts(turn.conversation_id, turn.turn_id);
		if (status === "failed") {
			workspaceLog.warn(`Workspace turn was stopped (${turn.turn_id})`, {
				event: "workspace.turn_failed",
				traceId: turn.turn_id,
				reason: turnFailure(reason).errorKind,
				...this.#diagnostics(),
			});
		}
		this.#events.append(turn.conversation_id, {
			type: "turn.finished",
			turnId: turn.turn_id,
			status: status === "failed" ? "error" : "cancelled",
			...(status === "failed" ? turnFailure(reason) : { error: reason }),
			...(replyThroughSeq !== undefined ? { replyThroughSeq } : {}),
			durationMs: Math.max(0, Date.parse(now) - Date.parse(turn.started_at)),
		});
		this.#running.delete(turn.turn_id);
		this.#forgetBrowserView(turn.conversation_id, turn.turn_id);
		this.#codeRuns.delete(turn.turn_id);
		this.#forgetTurnConnections(turn.turn_id);
		this.#turnPolicies.delete(turn.turn_id);
		this.#store.delete(`turn-checkpoint:${turn.turn_id}`);
		this.#store.delete(`approve-all:${turn.turn_id}`);
		for (const wake of this.#waiters.get(turn.turn_id) ?? []) wake();
		this.#waiters.delete(turn.turn_id);
	}

	async #linkConversationWork(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		workItemId: string,
	) {
		const link = { ...scope, conversationId: turn.conversationId, workItemId };
		const key = workLinkKey(link.conversationId, workItemId);
		if (this.#store.get(key)) return { workItemId };
		const source = this.#turn(turn.turnId);
		if (
			source?.actor_kind !== "user" ||
			source.conversation_id !== link.conversationId
		)
			throw new Error("A person must ask to link Work from this conversation");
		const privateChat = await this.#onlyOpenableBy(scope, source.actor_id);
		const core = coreQueryDb(this.env);
		const { afterSequence: cursor } = await readWorkStateChanges(core, {
			orgId: scope.organizationId,
			limit: 1,
		});
		const port = this.#tenantDataPort(scope, "user", turn, {
			shared: !privateChat,
		});
		const item = await port.workForChat(workItemId);
		if (!item)
			throw new Error("No Work Item with this id is reachable from this chat");
		const { card, details } = await readConversationWorkCard(
			core,
			item,
			privateChat ? source.actor_id : null,
		);
		this.#conversationRow(link.conversationId);
		if (!this.#store.get(key)) {
			this.ctx.storage.transactionSync(() => {
				this.#store.put<StoredWorkLink>(key, {
					...link,
					turnId: turn.turnId,
					cursor,
					card,
					details,
				});
				this.#store.put(
					`work-subscribe:${link.conversationId}:${workItemId}`,
					link,
				);
				this.#events.append(link.conversationId, {
					type: "work.card",
					turnId: turn.turnId,
					card,
				});
			});
		}
		await this.#scheduleAlarm(Date.now());
		return { workItemId };
	}

	/** Called by the Work change signal object for an exact, registered link. */
	async deliverConversationWorkChanges(
		link: ConversationWorkLink,
	): Promise<"linked" | "more" | "gone"> {
		return withWorkspaceCoreStore(this.env, this.ctx, async () => {
			this.bindScope(link);
			const key = workLinkKey(link.conversationId, link.workItemId);
			const stored = this.#store.get<StoredWorkLink>(key);
			if (!stored) return "gone";
			const source = this.#turn(stored.turnId);
			if (!source || source.conversation_id !== link.conversationId)
				return "gone";
			const session = {
				scope: link,
				actorId: source.actor_id,
				actorKind: "user",
				scopes: null,
			};
			const access = await workspaceSessionAccess(this.env, session, true);
			if (access === "unknown")
				throw new Error("Cannot verify conversation access");
			if (access === "denied") return "gone";
			const privateChat = await this.#onlyOpenableBy(link, source.actor_id);
			const port = this.#tenantDataPort(
				link,
				"user",
				{
					turnId: stored.turnId,
					conversationId: link.conversationId,
				},
				{ shared: !privateChat },
			);
			const item = await port.workForChat(link.workItemId);
			if (!item) return "gone";

			const core = coreQueryDb(this.env);
			const page = await readWorkStateChanges(core, {
				orgId: link.organizationId,
				workItemId: link.workItemId,
				afterSequence: stored.cursor,
				limit: 30,
			});
			const { card, details } = await readConversationWorkCard(
				core,
				item,
				privateChat ? source.actor_id : null,
			);
			const changed = JSON.stringify(card) !== JSON.stringify(stored.card);
			// A repeated wake after a retry only advances or displays a new state once.
			const current = this.#store.get<StoredWorkLink>(key);
			if (!current) return "gone";
			if (
				current.cursor !== stored.cursor ||
				JSON.stringify(current.card) !== JSON.stringify(stored.card)
			)
				return "more";
			if (page.events.length || changed) {
				const id = crypto.randomUUID();
				const report: PendingWorkReport = {
					conversationId: link.conversationId,
					sourceTurnId: source.turn_id,
					message: conversationWorkReport(page.events, current, {
						card,
						details,
					}),
					card,
				};
				this.ctx.storage.transactionSync(() => {
					this.#store.put(key, {
						...current,
						cursor: page.afterSequence,
						card,
						details,
					});
					this.#store.put(
						`work-report:${link.conversationId}:${String(this.#events.latestSeq()).padStart(16, "0")}:${id}`,
						report,
					);
					this.#events.append(link.conversationId, {
						type: "work.card",
						turnId: stored.turnId,
						card,
					});
				});
			}
			if (this.#hasPendingWorkReports()) await this.#scheduleAlarm(Date.now());
			return page.hasMore ? "more" : "linked";
		});
	}

	protected async subscribeConversationToWork(
		link: ConversationWorkLink,
	): Promise<void> {
		const api = this.env.API_SERVICE as unknown as {
			subscribeConversationToWork(link: ConversationWorkLink): Promise<void>;
		};
		await api.subscribeConversationToWork(link);
	}

	#hasPendingWorkReports(conversationId?: string): boolean {
		const prefix = conversationId
			? `work-report:${conversationId}:`
			: "work-report:";
		return !this.ctx.storage.kv
			.list({ prefix, limit: 1 })
			[Symbol.iterator]()
			.next().done;
	}

	async #flushConversationWork(scope: WorkspaceScope) {
		const storage = this.ctx.storage.kv;
		for (const [key, link] of storage.list<ConversationWorkLink>({
			prefix: "work-subscribe:",
		})) {
			await this.subscribeConversationToWork(link);
			storage.delete(key);
		}
		for (const [key, report] of storage.list<PendingWorkReport>({
			prefix: "work-report:",
		})) {
			const source = this.#turn(report.sourceTurnId);
			if (!source) {
				storage.delete(key);
				continue;
			}
			if (this.#runningTurnIn(report.conversationId)) continue;
			const session = {
				scope,
				actorId: source.actor_id,
				actorKind: "user",
				scopes: null,
			};
			const access = await workspaceSessionAccess(this.env, session, true);
			if (access === "unknown")
				throw new Error("Cannot verify Work update recipient");
			const tediId = source.tedi_id ?? undefined;
			if (
				access === "allowed" &&
				(!tediId ||
					(await isWorkspaceGuestTediAllowed(
						coreQueryDb(this.env),
						scope.organizationId,
						session,
						tediId,
					)))
			) {
				try {
					await this.sendTurn(
						scope,
						{
							turnId: key,
							conversationId: report.conversationId,
							actorId: source.actor_id,
							actorKind: "user",
							tediId,
							text: report.message,
							runReport: {
								workItemId: report.card.workItemId,
								title: report.card.title,
							},
						},
						"Work update",
					);
				} catch (error) {
					if (this.#runningTurnIn(report.conversationId)) continue;
					throw error;
				}
			}
			storage.delete(key);
		}
		return this.#hasPendingWorkReports();
	}

	async #trackWork(
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "track_work" }>,
		userId: string,
	) {
		const offer = this.#store.get<{ turnId: string; draft: TrackWorkDraft }>(
			`work-offer:${frame.conversationId}:${frame.offerId}`,
		);
		const source = offer && this.#turn(offer.turnId);
		if (
			!offer ||
			!source ||
			source.actor_id !== userId ||
			source.actor_kind !== "user"
		)
			throw new Error("This Work offer belongs to the person who asked");
		this.#conversationRow(frame.conversationId);
		const draft = TrackWorkDraftSchema.parse({
			...offer.draft,
			doneWhen: frame.doneWhen,
			...(typeof frame.projectId === "string"
				? { projectId: frame.projectId }
				: {}),
		});
		const textError = unsavableTextError([draft]);
		if (textError) throw new Error(textError);
		const turn = { conversationId: frame.conversationId, turnId: offer.turnId };
		if (this.#store.get(workLinkKey(turn.conversationId, frame.offerId)))
			return;
		const port = this.#tenantDataPort(scope, "user", turn);
		const item = await port.trackWork(frame.offerId, draft, userId);
		await this.#linkConversationWork(scope, turn, item.id);
	}

	/**
	 * The API reports on a run started from a conversation here. When the run
	 * ended, whoever started it (that tedi, else the workspace agent) replies
	 * in that conversation, in a turn of the person who started it; the turn
	 * only writes the reply. A conversation that is working, or a run whose
	 * starting turn is gone, gets a plain notice instead. A question shows the
	 * run's card again at the end of the conversation, where the person
	 * answers it. Each report is posted once.
	 */
	async reportAgentRun(
		scope: WorkspaceScope,
		report: AgentRunReport,
	): Promise<{ turnId: string } | null> {
		this.bindScope(scope);
		if (
			report.kind === "ended" &&
			this.#store.get(workLinkKey(report.conversationId, report.workItemId))
		) {
			// The MCP event subscription reports this settlement to the same tedi.
			return null;
		}
		const noticeId =
			report.kind === "question"
				? `agent-run-question:${report.attemptId}:${report.seq}`
				: `agent-run-ended:${report.attemptId}`;
		if (this.#store.get(noticeId)) return null;
		this.#store.put(noticeId, true);
		this.#store.put("activity-scope", scope);
		const notice = (event: WireEventBody) =>
			this.ctx.storage.transactionSync(() => {
				this.#ensureConversation(
					report.conversationId,
					"",
					new Date().toISOString(),
				);
				this.#events.append(report.conversationId, event);
			});
		if (report.kind === "question") {
			notice({
				type: "agent_run.question",
				turnId: noticeId,
				workItemId: report.workItemId,
				title: report.title,
				executor: report.executor,
			});
			return null;
		}
		const source = report.sourceTurnId
			? this.#turn(report.sourceTurnId)
			: undefined;
		const plain = () =>
			notice({
				type: "agent_run.ended",
				turnId: noticeId,
				text: runEndedNotice(report),
				workItemId: report.workItemId,
				title: report.title,
			});
		if (
			source?.conversation_id !== report.conversationId ||
			source.actor_kind !== "user" ||
			this.#runningTurnIn(report.conversationId)
		) {
			plain();
			return null;
		}
		try {
			const started = await this.sendTurn(
				scope,
				{
					conversationId: report.conversationId,
					actorId: source.actor_id,
					actorKind: "user",
					...(source.tedi_id ? { tediId: source.tedi_id } : {}),
					text: runReportPrompt(report),
					runReport: { workItemId: report.workItemId, title: report.title },
				},
				`${RUN_OUTCOME_LINE[report.outcome]}: ${report.title}`,
			);
			return { turnId: started.turnId };
		} catch (error) {
			workspaceLog.warn("The run report did not start a turn", {
				event: "workspace.run_report_failed",
				error,
				...this.#diagnostics(),
			});
			plain();
			return null;
		}
	}

	/** Whether a turn reports on a run: it writes a reply and runs no code. */
	#reportsRun(turnId: string): boolean {
		const [started] = this.#events.ofTurn(turnId, "turn.started");
		return started?.type === "turn.started" && Boolean(started.runReport);
	}

	#runReportRetries() {
		return (
			this.#store.get<Record<string, number>>(RUN_REPORT_RETRIES_KEY) ?? {}
		);
	}

	async #queueRunReportRetry(turn: TurnRow): Promise<boolean> {
		const turnId = turn.turn_id;
		const pending = this.#runReportRetries();
		if (
			pending[turnId] !== undefined ||
			this.#store.get(`run-report-retried:${turnId}`)
		)
			return false;
		const due = Date.now() + RUN_REPORT_RETRY_MS;
		this.ctx.storage.transactionSync(() => {
			this.#store.put(RUN_REPORT_RETRIES_KEY, { ...pending, [turnId]: due });
			this.#events.append(turn.conversation_id, {
				type: "turn.retrying",
				turnId,
			});
		});
		await this.#scheduleAlarm(due);
		return true;
	}

	#retryRunReports(scope: WorkspaceScope) {
		const pending = this.#runReportRetries();
		const now = Date.now();
		for (const [turnId, due] of Object.entries(pending)) {
			if (due > now) continue;
			const turn = this.#turn(turnId);
			const [started] = this.#events.ofTurn(turnId, "turn.started");
			if (
				turn?.status !== "failed" ||
				!isRunReportOverload(turn.error) ||
				started?.type !== "turn.started" ||
				!started.runReport
			) {
				delete pending[turnId];
				continue;
			}
			if (this.#runningTurnIn(turn.conversation_id)) {
				pending[turnId] = now + RUN_REPORT_RETRY_MS;
				continue;
			}
			delete pending[turnId];
			this.#store.put(`run-report-retried:${turnId}`, true);
			this.#store.run(
				"UPDATE turns SET status = 'running', error = NULL, finished_at = NULL WHERE turn_id = ?",
				turnId,
			);
			const controller = new AbortController();
			this.#running.set(turnId, controller);
			this.ctx.waitUntil(
				this.#execute(
					scope,
					turnId,
					turn.conversation_id,
					{
						actorId: turn.actor_id,
						actorKind: "user",
						...(turn.tedi_id ? { tediId: turn.tedi_id } : {}),
						modelId: defaultWorkspaceModelId(
							this.configuredModels(),
							this.personChatModelRef(),
						),
						text: started.text,
						runReport: started.runReport,
					},
					controller,
				),
			);
		}
		this.#store.put(RUN_REPORT_RETRIES_KEY, pending);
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
		this.bindScope(scope);
		return this.#events
			.replay(input.after ?? 0, input.conversationId ?? null, input.limit)
			.map((event) => this.#withTurnAuthors(event));
	}

	/** History paging for one conversation: the newest events before a cursor. */
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input: { before?: number | null; limit?: number } = {},
	): WireEvent[] {
		this.bindScope(scope);
		return this.#events
			.history(conversationId, input.before ?? null, input.limit)
			.map((event) => this.#withTurnAuthors(event));
	}

	#withTurnAuthors(event: WireEvent): WireEvent {
		if (event.type !== "turn.started") return event;
		const turn = this.#turn(event.turnId);
		if (!turn) return event;
		const authors = {
			authorId: turn.actor_id,
			authorKind:
				turn.actor_kind === "tedi" ? ("tedi" as const) : ("person" as const),
			respondingTediId: respondingTediId(turn),
		};
		return { ...event, ...authors };
	}

	listConversations(scope: WorkspaceScope): ConversationSummary[] {
		this.bindScope(scope);
		return this.#listConversations(this.#events.usageByConversation());
	}

	listPersonSchedules(scope: WorkspaceScope, userId: string) {
		this.bindScope(scope);
		return this.#store
			.exec<Pick<ChatScheduleRow, "id" | "kind" | "text" | "due_at">>(
				"SELECT id, kind, text, due_at FROM chat_schedules WHERE actor_id = ? ORDER BY due_at, id",
				userId,
			)
			.map((row) => ({
				id: row.id,
				kind: row.kind,
				text: row.text,
				nextRunAt: new Date(row.due_at).toISOString(),
			}));
	}

	cancelPersonSchedule(scope: WorkspaceScope, userId: string, id: string) {
		this.bindScope(scope);
		const [row] = this.#store.exec<{ id: string }>(
			"DELETE FROM chat_schedules WHERE id = ? AND actor_id = ? RETURNING id",
			id,
			userId,
		);
		return { removed: Boolean(row) };
	}

	/**
	 * Pilot: bring this workspace's own feed cursor and output index up to the
	 * retained core ledger, resuming from its own cursor (an empty store after
	 * a restore replays from the start), and report how it compares with the
	 * core projection that search still reads.
	 */
	async syncFeedOwnerStore(
		scope: WorkspaceScope,
	): Promise<FeedOwnerReadout | "disabled"> {
		if (
			this.env.WORKSPACE_FEED_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled";
		return withWorkspaceCoreStore(this.env, this.ctx, () =>
			this.#projection.writeOutputs(async () => {
				this.bindScope(scope);
				const db = coreDb(this.env);
				const owner = new FeedOwnerStore(this.#store);
				const startedAt = owner.cursor();
				for (;;) {
					const cursor = owner.cursor();
					const page = await listWorkspaceFeedLedger(db, {
						...scope,
						fromSeq: cursor + 1,
						limit: 500,
					});
					if (page.length === 0) break;
					const { lastSeq } = this.ctx.storage.transactionSync(() =>
						owner.apply(page),
					);
					if (lastSeq <= cursor) break;
				}
				const rows = await listWorkspaceOutputIndexCurrent(
					coreQueryDb(this.env),
					scope,
				);
				const coreCursor = await getWorkspaceFeedCursor(db, scope);
				return owner.readout(startedAt, coreCursor, rows);
			}),
		);
	}

	/**
	 * Pilot: copy this workspace's calendar coordinator configurations and
	 * personal delegations from core into the owner store (replay-safe, a
	 * stored revocation stays) and report parity. Core stays authoritative.
	 */
	async syncCalendarOwnerStore(
		scope: WorkspaceScope,
	): Promise<CalendarOwnerReadout | "disabled"> {
		if (
			this.env.WORKSPACE_CALENDAR_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled";
		return withWorkspaceCoreStore(this.env, this.ctx, () =>
			this.#projection.writeOutputs(async () => {
				this.bindScope(scope);
				const db = coreQueryDb(this.env);
				const configurations = await listCalendarCoordinators(
					db,
					scope.organizationId,
					scope.workspaceId,
				);
				const delegations = await listWorkspacePersonalResourceDelegations(
					db,
					scope,
				);
				const owner = new CalendarOwnerStore(this.#store);
				this.ctx.storage.transactionSync(() => {
					for (const c of configurations)
						owner.putConfiguration({
							id: c.id,
							ownerUserId: c.ownerUserId,
							revision: c.revision,
							mode: c.mode,
							configuration: c.configuration,
							updatedAt: c.updatedAt,
						});
					for (const d of delegations)
						owner.putDelegation({
							id: d.id,
							ownerUserId: d.ownerUserId,
							tediId: d.tediId,
							skillId: d.skillId,
							resourceId: d.resourceId,
							operations: d.operations,
							expiresAt: d.expiresAt,
							revokedAt: d.revokedAt,
						});
				});
				return owner.readout(
					configurations,
					delegations.map((d) => ({
						id: d.id,
						ownerUserId: d.ownerUserId,
						revokedAt: d.revokedAt,
						expiresAt: d.expiresAt,
					})),
				);
			}),
		);
	}

	async readKernelConversationProjection(
		scope: WorkspaceScope,
		input: {
			conversationId: string;
			userId: string;
			includePins: boolean;
			includePolicy?: boolean;
		},
	): Promise<ConversationProjection | "disabled" | null> {
		if (
			this.env.WORKSPACE_CONVERSATION_PILOT !==
			JSON.stringify([scope.organizationId, scope.workspaceId])
		)
			return "disabled";
		return withWorkspaceCoreStore(this.env, this.ctx, () =>
			this.#projection.writeOutputs(async () => {
				this.bindScope(scope);
				const db = coreDb(this.env);
				const key = {
					organizationId: scope.organizationId,
					conversationId: input.conversationId,
				};
				const conversation = await getKernelConversation(db, key);
				if (
					conversation?.workspaceId !== scope.workspaceId ||
					conversation.deletedAt
				) {
					dropConversationPolicyProjection(this.#store, input.conversationId);
					return null;
				}
				const pins = input.includePins
					? await listConversationArtifactPins(db, { ...key, limit: 201 })
					: undefined;
				const grants = await listKernelConversationGrants(db, {
					...key,
					limit: 50,
				});
				if (
					!input.userId ||
					(grants.length &&
						!grants.some(
							(grant) => grant.granteeDescopeUserId === input.userId,
						))
				) {
					dropConversationPolicyProjection(this.#store, input.conversationId);
					return null;
				}
				const role = await readWorkspaceRuntimeRole(
					coreQueryDb(this.env),
					scope,
					{ actorKind: "user", actorId: input.userId },
				);
				if (!operationAllowed(role, "app.chat")) {
					dropConversationPolicyProjection(this.#store, input.conversationId);
					return null;
				}
				// Capabilities and session policies are read only after grant and role
				// passed, from the same authoritative rows the API reads.
				const policy = input.includePolicy
					? {
							capabilities: await listConversationCapabilities(db, key),
							sessionPolicies: await listConversationSessionPolicies(db, key),
						}
					: undefined;
				if (
					pins &&
					(pins.length > 200 ||
						new TextEncoder().encode(JSON.stringify(pins)).length > 100_000)
				)
					throw new Error("Conversation pins exceed the workspace pilot limit");
				return this.ctx.storage.transactionSync(() =>
					storeConversationProjection(this.#store, {
						conversation,
						pins,
						policy,
					}),
				);
			}),
		);
	}

	/** The newest 200 conversations of the list, or of the archive. */
	#listConversations(
		usage: Map<string, UsageTotals>,
		archived = false,
	): ConversationSummary[] {
		// Who sent each conversation's first message, read in one pass. With
		// MIN() SQLite takes the other columns from that same earliest turn.
		const starters = new Map(
			this.#store
				.exec<{
					conversation_id: string;
					actor_kind: string;
					actor_id: string;
				}>(
					"SELECT conversation_id, actor_kind, actor_id, MIN(started_at) AS first_at FROM turns GROUP BY conversation_id",
				)
				.filter((turn) => turn.actor_kind !== "user")
				.map((turn) => [
					turn.conversation_id,
					{
						kind:
							turn.actor_kind === "tedi"
								? ("tedi" as const)
								: ("agent" as const),
						id: turn.actor_id,
					},
				]),
		);
		return this.#store
			.exec<{
				id: string;
				title: string | null;
				updated_at: string;
				last_turn_at: string | null;
				archived_at: string | null;
				pinned_at: string | null;
				running: number;
				pending_approvals: number;
				recipient_tedi_id: string | null;
			}>(
				`SELECT c.id, c.title, c.updated_at, c.last_turn_at, c.archived_at, c.pinned_at,
				EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id AND t.status = 'running') AS running,
				(SELECT COUNT(*) FROM approvals a WHERE a.conversation_id = c.id AND a.status = 'pending') AS pending_approvals,
				COALESCE(recipient.tedi_id, CASE recipient.actor_kind WHEN 'tedi' THEN recipient.actor_id END) AS recipient_tedi_id
				FROM conversations c LEFT JOIN turns recipient ON recipient.turn_id = (${CHAT_RECIPIENT_TURN})
				WHERE c.archived_at IS ${archived ? "NOT NULL" : "NULL"}
				ORDER BY c.pinned_at IS NULL, c.updated_at DESC LIMIT 200`,
			)
			.map((row) => ({
				id: row.id,
				title: row.title,
				updatedAt: row.updated_at,
				lastTurnAt: row.last_turn_at,
				...(row.running ? { running: true } : {}),
				...(row.pending_approvals
					? { pendingApprovals: row.pending_approvals }
					: {}),
				...(row.archived_at ? { archivedAt: row.archived_at } : {}),
				...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
				...(usage.has(row.id) ? { usage: usage.get(row.id) } : {}),
				...(starters.has(row.id) ? { startedBy: starters.get(row.id) } : {}),
				tediId: row.recipient_tedi_id,
			}));
	}

	refreshPersonalHomePage<Kind extends keyof PersonalHomeRows>(
		owner: PersonalHomeOwner,
		kind: Kind,
		key: string,
		rows: PersonalHomeRows[Kind],
	): PersonalHomeRows[Kind] {
		return this.#personChats.refreshPersonalHomePage(owner, kind, key, rows);
	}

	recordPersonChats(
		owner: PersonChatsOwner,
		snapshot: PersonChatsSnapshot,
	): boolean {
		return this.#personChats.recordPersonChats(owner, snapshot);
	}

	listPersonChats(owner: PersonChatsOwner, limit = 100): PersonChat[] {
		return this.#personChats.listPersonChats(owner, limit);
	}

	forgetPersonChatWorkspace(owner: PersonChatsOwner, workspaceId: string) {
		return this.#personChats.forgetPersonChatWorkspace(owner, workspaceId);
	}

	personChatSequence(owner: PersonChatsOwner, workspaceId: string): number {
		return this.#personChats.personChatSequence(owner, workspaceId);
	}

	rebuildPersonChats(
		scope: WorkspaceScope,
		previousUserIds: string[] = [],
	): Promise<void> {
		return this.#personChats.rebuildPersonChats(scope, previousUserIds);
	}

	conversationRedirect(
		scope: WorkspaceScope,
		id: string,
	): ConversationAddress | null {
		return this.#moves.conversationRedirect(scope, id);
	}

	moveConversation(
		scope: WorkspaceScope,
		id: string,
		targetWorkspaceId: string,
	): Promise<ConversationMoveResult> {
		return this.#moves.moveConversation(scope, id, targetWorkspaceId);
	}

	conversationImportCursor(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
	): number {
		return this.#moves.conversationImportCursor(scope, transfer, table);
	}

	importConversationPage(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
		after: number,
		rows: ConversationTransferRow[],
	): number {
		return this.#moves.importConversationPage(
			scope,
			transfer,
			table,
			after,
			rows,
		);
	}

	finishConversationImport(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		metadata: ConversationMetadata,
		compaction?: string,
	): void {
		return this.#moves.finishConversationImport(
			scope,
			transfer,
			metadata,
			compaction,
		);
	}

	/** Whether this workspace has the conversation; deleted ones are gone. */
	hasConversation(scope: WorkspaceScope, conversationId: string): boolean {
		this.bindScope(scope);
		return (
			this.#store.exec(
				"SELECT 1 FROM conversations WHERE id = ?",
				String(conversationId),
			).length > 0
		);
	}

	listConversationTurnIds(scope: WorkspaceScope, conversationId: string) {
		this.bindScope(scope);
		return this.#store
			.exec<{ turn_id: string }>(
				"SELECT turn_id FROM turns WHERE conversation_id = ?",
				conversationId,
			)
			.map((row) => row.turn_id);
	}

	readTurn(scope: WorkspaceScope, turnId: string) {
		this.bindScope(scope);
		const row = this.#turn(turnId);
		if (!row) return null;
		const model = this.#events.ofTurn(turnId, "turn.model").at(-1);
		return {
			turnId,
			conversationId: row.conversation_id,
			status: row.status,
			text: row.text,
			error: row.error,
			startedAt: row.started_at,
			finishedAt: row.finished_at,
			firstSeq: row.first_seq,
			actorKind: row.actor_kind,
			model: model?.type === "turn.model" ? model.model : null,
		};
	}

	async agentBrowserChat(
		scope: WorkspaceScope,
		sessionId: string,
		operation: AgentBrowserChatOperation,
	): ReturnType<AgentBrowserChatRuntime["agentBrowserChat"]> {
		this.bindScope(scope);
		const actorId = `external-agent-session:${sessionId}`;
		const { turnId } = operation;
		const deletedKey = `agent-browser-chat-deleted:${actorId}:${turnId}`;
		const owned = (turn: TurnRow | undefined): turn is TurnRow =>
			turn?.actor_kind === "external_agent" && turn.actor_id === actorId;
		let turn = this.#turn(turnId);
		if (!turn && this.#store.get(deletedKey))
			return operation.type === "delete" ? "deleted" : null;
		const modelKey = `agent-browser-chat-model:${actorId}:${turnId}`;
		if (!turn && operation.type === "send") {
			// The same check a person's pick passes: only a model the
			// organization offers in chat is accepted.
			await this.sendTurn(scope, {
				turnId,
				actorId,
				actorKind: "external_agent",
				text: operation.text,
				...(operation.modelId ? { modelId: operation.modelId } : {}),
			});
			turn = this.#turn(turnId);
			if (operation.modelId && turn)
				this.#store.put(modelKey, operation.modelId);
		}
		if (!owned(turn)) return null;
		if (operation.type === "delete") {
			// A browser check owns exactly one turn. Refuse a chat that a
			// different caller continued or that still has a reply in progress.
			if (
				turn.status === "running" ||
				this.#queue.queuedMessages(turn.conversation_id).length ||
				this.listConversationTurnIds(scope, turn.conversation_id).length !== 1
			)
				return "busy";
			this.#conversationRow(turn.conversation_id);
			this.#removeConversation(turn.conversation_id, { deletedKey });
			return "deleted";
		}
		return {
			turnId,
			conversationId: turn.conversation_id,
			status: turn.status,
			reply: turn.text?.slice(0, 4000) ?? null,
			error: turn.error?.slice(0, 1000) ?? null,
			model: this.#store.get<string>(modelKey) ?? null,
		};
	}

	/** Resolve when the turn is no longer running, or after `timeoutMs`. */
	async awaitTurn(scope: WorkspaceScope, turnId: string, timeoutMs: number) {
		this.bindScope(scope);
		const row = this.#turn(turnId);
		if (!row) throw new Error("Unknown turn");
		if (row.status !== "running" || timeoutMs <= 0)
			return this.#turnOutcome(row);
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, timeoutMs);
			const waiters = this.#waiters.get(turnId) ?? [];
			waiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
			this.#waiters.set(turnId, waiters);
		});
		return this.#turnOutcome(this.#turn(turnId) ?? row);
	}

	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport> {
		return this.#activity.exportChangeRecords(scope, query);
	}

	/** The workspace's memory as a portable bundle; the api checks who may export. */
	exportMemory(scope: WorkspaceScope) {
		this.bindScope(scope);
		return exportMemoryBundle(this.#memory);
	}

	readChangeRecords(
		scope: WorkspaceScope,
		query: ChangeRecordQuery = {},
	): Promise<ChangeRecord[]> {
		return this.#activity.readChangeRecords(scope, query);
	}

	/** The inverse of a successful chat file action, in this workspace only. */
	readFileActionUndo(
		scope: WorkspaceScope,
		approvalId: string,
	): WorkspaceFileUndo | undefined {
		this.bindScope(scope);
		return this.#store.get<WorkspaceFileUndo>(`file-action-undo:${approvalId}`);
	}

	readMessages(
		scope: WorkspaceScope,
		conversationId: string,
		limit = 200,
	): Message[] {
		this.bindScope(scope);
		return this.#history(conversationId, limit);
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
		return this.#approvals.decideApproval(scope, input);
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
		return this.#approvals.decideApprovals(scope, input);
	}

	#runningTurnIn(conversationId: string): TurnRow | undefined {
		return this.#store.exec<TurnRow>(
			"SELECT * FROM turns WHERE conversation_id = ? AND status = 'running' LIMIT 1",
			conversationId,
		)[0];
	}

	takeQueuedMessages(scope: WorkspaceScope, turnId: string): AddedMessage[] {
		return this.#queue.takeQueuedMessages(scope, turnId);
	}

	#assertConversationWritable(conversationId: string) {
		if (this.#store.get(`conversation-transfer:${conversationId}`))
			throw new Error("This conversation is being moved");
	}

	#conversationRow(conversationId: string) {
		this.#assertConversationWritable(conversationId);
		const [row] = this.#store.exec<{
			archived_at: string | null;
			pinned_at: string | null;
		}>(
			"SELECT archived_at, pinned_at FROM conversations WHERE id = ?",
			String(conversationId),
		);
		if (!row) throw new Error("Unknown conversation");
		return row;
	}

	/**
	 * A conversation update is a ledger event, and the ledger sends an event
	 * only to the chats that follow its conversation. This sends it to the
	 * chats that follow another one, so every open list changes.
	 */
	#announceConversation(event: WireEvent) {
		const frame = JSON.stringify(event);
		this.#pushSerial = this.#pushSerial.then(async () => {
			for (const ws of this.ctx.getWebSockets()) {
				const attachment = ws.deserializeAttachment() as
					| (WorkspaceSession & { conversationId?: string | null })
					| null;
				if (
					!attachment?.conversationId ||
					attachment.conversationId === event.conversationId ||
					!(await workspaceSessionAllowed(this.env, attachment))
				)
					continue;
				try {
					ws.send(frame);
				} catch {
					/* a closed socket is dropped by the runtime */
				}
			}
		});
		trackWorkspaceWaitUntil(this.ctx, this.#pushSerial);
	}

	/** Give a conversation a new name. Every open chat hears it. */
	renameConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; title: string },
	): void {
		this.bindScope(scope);
		const title = String(input.title ?? "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 80);
		if (!title) throw new Error("A conversation needs a name");
		this.#conversationRow(input.conversationId);
		this.#setTitle(input.conversationId, title);
	}

	#setTitle(conversationId: string, title: string) {
		if (
			!this.#store.exec(
				"SELECT 1 FROM conversations WHERE id = ?",
				conversationId,
			).length ||
			this.#store.get(`conversation-transfer:${conversationId}`)
		)
			return;
		// `updated_at` moves too, so a chat that replays an older name keeps this one.
		this.#store.run(
			"UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
			title,
			new Date().toISOString(),
			conversationId,
		);
		this.#announceConversation(
			this.#events.append(conversationId, {
				type: "conversation.updated",
				conversationId,
				title,
				tediId: this.#conversationTediId(conversationId),
			}),
		);
	}

	/**
	 * Name a conversation after its first reply, in one short call to the
	 * turn's model. Runs after the reply was sent. A name a person gave, a
	 * later reply or any failure leaves the first-message name in place.
	 */
	async #nameConversation(plan: TurnPlan, reply: string) {
		const { conversationId, turnId } = plan;
		try {
			const [started] = this.#events.ofTurn(turnId, "turn.started");
			if (started?.type !== "turn.started") return;
			const placeholder = firstMessageTitle(started.text);
			const unnamed = () => {
				const [row] = this.#store.exec<{
					title: string | null;
					answered: number;
				}>(
					"SELECT c.title, (SELECT COUNT(*) FROM turns t WHERE t.conversation_id = c.id AND t.turn_id != ? AND t.status = 'finished') AS answered FROM conversations c WHERE c.id = ?",
					turnId,
					conversationId,
				);
				return (
					!!placeholder && row?.title === placeholder && row.answered === 0
				);
			};
			if (!unnamed()) return;
			const model = this.titleModelFor(plan);
			if (!model) return;
			const answer = await model
				.stream(
					{
						systemPrompt: TITLE_PROMPT,
						messages: [
							{
								role: "user",
								content: `Message:\n${started.text.slice(0, 2_000)}\n\nReply:\n${reply.slice(0, 2_000)}`,
								timestamp: Date.now(),
							},
						],
					},
					{ maxTokens: 200, signal: AbortSignal.timeout(20_000) },
				)
				.result();
			if (answer.stopReason === "error" || answer.stopReason === "aborted")
				return;
			const title = generatedTitle(
				answer.content
					.filter(
						(block): block is { type: "text"; text: string } =>
							block.type === "text",
					)
					.map((block) => block.text)
					.join(""),
			);
			if (title && title !== placeholder && unnamed())
				this.#setTitle(conversationId, title);
		} catch (error) {
			workspaceLog.warn("The conversation kept its first-message name", {
				event: "workspace.conversation_title_failed",
				error,
				...this.#diagnostics(),
			});
		}
	}

	/**
	 * Archive a conversation, or put it back. An archived conversation keeps
	 * everything; it only leaves the list. Every open chat hears it.
	 */
	archiveConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; archived: boolean },
	): void {
		this.bindScope(scope);
		const row = this.#conversationRow(input.conversationId);
		if (input.archived === (row.archived_at !== null)) return;
		const now = new Date().toISOString();
		const archivedAt = input.archived ? now : null;
		this.#store.run(
			"UPDATE conversations SET archived_at = ?, updated_at = ? WHERE id = ?",
			archivedAt,
			now,
			input.conversationId,
		);
		this.#announceConversation(
			this.#events.append(input.conversationId, {
				type: "conversation.updated",
				conversationId: input.conversationId,
				archivedAt,
				tediId: this.#conversationTediId(input.conversationId),
			}),
		);
	}

	#pinConversation(
		scope: WorkspaceScope,
		{
			conversationId,
			pinned,
		}: {
			conversationId: string;
			pinned: boolean;
		},
	): void {
		this.bindScope(scope);
		const row = this.#conversationRow(conversationId);
		if (pinned === (row.pinned_at !== null)) return;
		const now = new Date().toISOString();
		const pinnedAt = pinned ? now : null;
		this.#store.run(
			"UPDATE conversations SET pinned_at = ?, updated_at = ? WHERE id = ?",
			pinnedAt,
			now,
			conversationId,
		);
		this.#announceConversation(
			this.#events.append(conversationId, {
				type: "conversation.updated",
				conversationId,
				pinnedAt,
				tediId: this.#conversationTediId(conversationId),
			}),
		);
	}

	/**
	 * Delete a conversation with its messages, replies and waiting changes.
	 * This cannot be undone. Files the conversation saved stay in the
	 * workspace. A conversation that is still working is refused, so no reply
	 * writes into a conversation that is gone.
	 */
	deleteConversation(scope: WorkspaceScope, conversationId: string): void {
		this.bindScope(scope);
		this.#conversationRow(conversationId);
		if (this.#runningTurnIn(conversationId))
			throw new Error("Stop the reply before you delete this conversation");
		this.#removeConversation(conversationId);
	}

	#removeConversation(
		conversationId: string,
		{
			redirect,
			deletedKey,
		}: {
			redirect?: ConversationAddress;
			deletedKey?: string;
		} = {},
	): void {
		// Read before the turns go; their lists drop it on the next flush.
		const participants = conversationParticipants(this.#store, conversationId);
		this.ctx.storage.transactionSync(() => {
			// The web grants table exists only once a turn has used the web.
			this.#store.run(WEB_SCHEMA);
			for (const turn of this.#store.exec<{ turn_id: string }>(
				"SELECT turn_id FROM turns WHERE conversation_id = ?",
				conversationId,
			))
				this.#store.delete(`create-origins:${turn.turn_id}`);
			for (const approval of this.#store.exec<{ approval_id: string }>(
				"SELECT approval_id FROM approvals WHERE conversation_id = ?",
				conversationId,
			)) {
				this.#store.delete(`approval-result:${approval.approval_id}`);
				this.#store.delete(`approval-wait:${approval.approval_id}`);
			}
			for (const table of [
				"approvals",
				"queued_messages",
				"messages",
				"events",
				"turns",
				"web_domain_grants",
				"chat_schedules",
			])
				this.#store.run(
					`DELETE FROM ${table} WHERE conversation_id = ?`,
					conversationId,
				);
			this.#store.run("DELETE FROM conversations WHERE id = ?", conversationId);
			this.#store.delete(`decision-notes:${conversationId}`);
			this.#store.delete(`compaction:${conversationId}`);
			for (const prefix of [
				"approval-mode",
				"work-link",
				"work-offer",
				"work-report",
				"work-subscribe",
			])
				this.#store.deleteKeysWithPrefix?.(`${prefix}:${conversationId}:`);
			if (deletedKey) this.#store.put(deletedKey, true);
			if (redirect) {
				this.#store.put(`conversation-redirect:${conversationId}`, redirect);
				this.#store.delete(`conversation-transfer:${conversationId}`);
				this.#store.put(
					"conversation-transfers",
					(this.#store.get<string[]>("conversation-transfers") ?? []).filter(
						(id) => id !== conversationId,
					),
				);
			}
		});
		this.#personChats.markPersonChats(participants);
		this.#personChats.flushPersonChatsSoon();
		workspaceLog.info("Workspace conversation deleted", {
			event: "workspace.conversation_deleted",
			...this.#diagnostics(),
		});
		const usage = sumUsageTotals(this.#events.usageByConversation().values());
		const frame = JSON.stringify({
			type: "conversation.deleted",
			conversationId,
			cursor: this.#events.latestSeq(),
			...(usage ? { usage } : {}),
		} satisfies WireControlFrame);
		// After the events already on their way, so no chat sees the
		// conversation come back.
		this.#pushSerial = this.#pushSerial.then(async () => {
			for (const ws of this.ctx.getWebSockets()) {
				if (
					!(await workspaceSessionAllowed(this.env, ws.deserializeAttachment()))
				)
					continue;
				try {
					ws.send(frame);
				} catch {
					/* a closed socket is dropped by the runtime */
				}
			}
		});
		trackWorkspaceWaitUntil(this.ctx, this.#pushSerial);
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
		return this.#stagedCalls.callBinding(scope, input);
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
		this.#saveProgress(turn.conversation_id, turnId, progress);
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
		if (this.#reportsRun(turnId))
			throw new Error(
				"This reply only reports on the run: it cannot run code. Write the report.",
			);
		if (turn?.status === "running")
			this.#codeRuns.set(turnId, {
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
		const run = this.#codeRuns.get(turnId);
		if (run?.id !== runId) return;
		this.#codeRuns.delete(turnId);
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
		this.#emitLoopEvent(turn.conversation_id, turnId, event);
	}

	override async fetch(request: Request): Promise<Response> {
		return this.#socket.fetch(request);
	}

	override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
		return this.#socket.webSocketMessage(ws, message);
	}

	override webSocketClose(
		ws: WebSocket,
		code: number,
		_reason: string,
		wasClean: boolean,
	) {
		return this.#socket.webSocketClose(ws, code, _reason, wasClean);
	}

	override webSocketError(_ws: WebSocket, error: unknown) {
		return this.#socket.webSocketError(_ws, error);
	}

	override async alarm(alarmInfo?: AlarmInvocationInfo) {
		return withWorkspaceCoreStore(this.env, this.ctx, async () => {
			try {
				await this.#runAlarm();
			} catch (error) {
				workspaceLog.error("Workspace alarm failed; the runtime retries it", {
					event: "workspace.alarm_failed",
					error,
					retryCount: alarmInfo?.retryCount ?? 0,
					...this.#diagnostics(),
				});
				throw error;
			}
		});
	}

	async #runAlarm() {
		for (const turn of this.#store.exec<TurnRow>(
			"SELECT * FROM turns WHERE status = 'running'",
		)) {
			const [last] = this.#store.exec<{ at: string | null }>(
				"SELECT max(at) AS at FROM events WHERE turn_id = ?",
				turn.turn_id,
			);
			const reason = !this.#running.has(turn.turn_id)
				? "no_executor"
				: Date.now() - Date.parse(last?.at ?? turn.started_at) >=
					  TURN_IDLE_TIMEOUT_MS
					? "idle"
					: null;
			if (!reason) continue;
			workspaceLog.warn("Workspace alarm stopped a turn", {
				event: "workspace.turn_stopped",
				reason,
				...this.#diagnostics(),
			});
			this.#stopTurn(
				turn,
				reason === "idle"
					? "Stopped: no progress for 15 minutes."
					: "Stopped: no live executor for this turn.",
				"failed",
			);
		}
		// A turn that failed or was cut off left its unread messages behind.
		const scope = this.#store.get<WorkspaceScope>("activity-scope");
		if (scope)
			for (const row of this.#store.exec<{ conversation_id: string }>(
				"SELECT DISTINCT conversation_id FROM queued_messages WHERE status IN ('queued', 'next')",
			))
				await this.#queue.startQueuedMessage(scope, row.conversation_id);
		if (scope) await this.#deliverChatSchedules(scope);
		if (scope) this.#retryRunReports(scope);
		const pendingWorkReports =
			scope &&
			(await this.#flushConversationWork(scope).catch((error: unknown) => {
				workspaceLog.warn("Work updates are still queued", {
					event: "workspace.work_updates_pending",
					error,
					...this.#diagnostics(),
				});
				return true;
			}));
		for (const [outputId, pending] of Object.entries(
			this.#transfers.outputTransfers(),
		)) {
			try {
				await this.#transfers.runOutputTransfer(outputId, pending);
			} catch (error) {
				console.error("Workspace output transfer pending", error);
			}
		}
		await this.#projection.serializePublish(() =>
			this.#projection.flushOutputProjections(),
		);
		await this.#activity.flushActivity();
		await this.#activity.flushActivityPush();
		const nextReportRetry = Math.min(
			...Object.values(this.#runReportRetries()),
		);
		if (
			pendingWorkReports ||
			Number.isFinite(nextReportRetry) ||
			this.#store.get<string>("pending-activity-push") ||
			this.#running.size > 0 ||
			Object.keys(this.#transfers.outputTransfers()).length > 0 ||
			Object.keys(this.#projection.pendingOutputProjections()).length > 0 ||
			(
				await this.#ledger.list({
					afterSequence: this.#store.get<number>("activity-sequence") ?? 0,
					limit: 1,
				})
			).length > 0 ||
			this.#activityRecords.list({
				afterSequence: this.#store.get<number>("event-activity-sequence") ?? 0,
				limit: 1,
			}).length > 0 ||
			this.#activity.usageUnpublished()
		) {
			await this.#scheduleAlarm(
				Math.min(nextReportRetry, Date.now() + KEEPALIVE_MS),
			);
			return;
		}
		if (!this.#store.get<string[]>("conversation-transfers")?.length)
			this.#events.trim();
	}

	// ------------------------------------------------------------- internals

	#assertChatTaskPending(
		conversationId: string,
		task: NonNullable<TurnRequest["scheduledTask"]>,
	) {
		this.#conversationRow(conversationId);
		if (
			!this.#store.exec<{ id: string }>(
				"SELECT id FROM chat_schedules WHERE id = ? AND conversation_id = ? AND due_at = ?",
				task.id,
				conversationId,
				task.dueAt,
			).length
		)
			throw new Error("This chat task is no longer scheduled");
	}

	async #deliverChatSchedules(scope: WorkspaceScope) {
		const now = Date.now();
		const due = this.#store.exec<ChatScheduleRow>(
			`SELECT * FROM chat_schedules WHERE due_at <= ?
			 ORDER BY CASE kind WHEN 'reminder' THEN 0 ELSE 1 END, due_at LIMIT 50`,
			now,
		);
		for (const schedule of due) {
			if (this.#store.get(`conversation-transfer:${schedule.conversation_id}`))
				continue;
			const access = await workspaceSessionAccess(
				this.env,
				{
					scope,
					actorId: schedule.actor_id,
					actorKind: "user",
					scopes: null,
				},
				true,
			);
			if (access === "unknown") continue;
			const active = () =>
				!this.#store.get(`conversation-transfer:${schedule.conversation_id}`) &&
				this.#store.exec<{ id: string }>(
					"SELECT id FROM chat_schedules WHERE id = ? AND due_at = ?",
					schedule.id,
					schedule.due_at,
				).length > 0;
			if (!active()) continue;
			const turnId = `chat-schedule:${schedule.id}:${schedule.due_at}`;
			if (access === "allowed" && schedule.kind === "task") {
				if (this.#runningTurnIn(schedule.conversation_id)) continue;
				try {
					await this.sendTurn(
						scope,
						{
							conversationId: schedule.conversation_id,
							actorId: "workspace_object",
							actorKind: "service",
							turnId,
							text: schedule.text,
							scheduledTask: { id: schedule.id, dueAt: schedule.due_at },
						},
						`Scheduled task: ${schedule.text}`,
					);
				} catch (error) {
					workspaceLog.warn("Scheduled chat task has not started yet", {
						event: "workspace.chat_task_deferred",
						error,
						...this.#diagnostics(),
					});
					continue;
				}
			}
			this.ctx.storage.transactionSync(() => {
				if (!active()) return;
				if (access === "allowed" && schedule.kind === "reminder")
					this.#events.append(schedule.conversation_id, {
						type: "reminder.posted",
						turnId,
						text: schedule.text,
					});
				if (access === "allowed" && schedule.repeat_ms > 0) {
					const periods =
						Math.floor((Date.now() - schedule.due_at) / schedule.repeat_ms) + 1;
					this.#store.run(
						"UPDATE chat_schedules SET due_at = ? WHERE id = ?",
						schedule.due_at + periods * schedule.repeat_ms,
						schedule.id,
					);
				} else {
					this.#store.run(
						"DELETE FROM chat_schedules WHERE id = ?",
						schedule.id,
					);
				}
			});
		}
		const [next] = this.#store.exec<{ at: number | null }>(
			"SELECT min(due_at) AS at FROM chat_schedules",
		);
		if (next?.at != null)
			await this.#scheduleAlarm(
				next.at <= Date.now() ? Date.now() + KEEPALIVE_MS : next.at,
			);
	}

	async #scheduleAlarm(due: number) {
		await this.ctx.storage.transaction(async (storage) => {
			const alarm = await storage.getAlarm();
			if (alarm === null || alarm > due) await storage.setAlarm(due);
		});
	}

	protected pushActivity(scope: WorkspaceScope) {
		return this.#activity.pushActivity(scope);
	}

	protected projectUsage(
		scope: WorkspaceScope,
		counts: WorkspaceUsage,
	): Promise<void> {
		return this.#activity.projectUsage(scope, counts);
	}

	protected projectEvent(event: WorkspaceChangeInput): Promise<void> {
		return this.#activity.projectEvent(event);
	}

	protected projectAction(
		scope: WorkspaceScope,
		record: ChangeRecord,
	): Promise<void> {
		return this.#activity.projectAction(scope, record);
	}

	replayActivity(scope: WorkspaceScope, input: ActivityPageInput = {}) {
		return this.#activity.replayActivity(scope, input);
	}

	reconcileActivity(scope: WorkspaceScope, input: ActivityPageInput = {}) {
		return this.#activity.reconcileActivity(scope, input);
	}

	refreshOutputProjection(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<void> {
		return this.#projection.refreshOutputProjection(scope, outputId);
	}

	protected projectOutput(scope: WorkspaceScope, outputId: string) {
		return this.#projection.projectOutput(scope, outputId);
	}

	#control(ws: WebSocket, frame: WireControlFrame) {
		return this.#socket.control(ws, frame);
	}

	#forgetBrowserView(conversationId: string, turnId: string) {
		return this.#socket.forgetBrowserView(conversationId, turnId);
	}

	#browserSocketSession(
		ws: WebSocket,
		senderId: string,
		conversationId: string,
	) {
		return this.#socket.browserSocketSession(ws, senderId, conversationId);
	}

	#browserViewer(
		scope: WorkspaceScope,
		senderId: string,
		turnId: string,
		conversationId: string,
		approvalRequestId?: string,
	): GuestBrowserViewer {
		return this.#socket.browserViewer(
			scope,
			senderId,
			turnId,
			conversationId,
			approvalRequestId,
		);
	}

	#push(event: WireEvent) {
		return this.#socket.push(event);
	}

	#conversationRecipientTurn(conversationId: string): TurnRow | undefined {
		return this.#store.exec<TurnRow>(
			`SELECT recipient.* FROM conversations c
			JOIN turns recipient ON recipient.turn_id = (${CHAT_RECIPIENT_TURN})
			WHERE c.id = ?`,
			conversationId,
		)[0];
	}

	#conversationTediId(conversationId: string): string | null {
		const turn = this.#conversationRecipientTurn(conversationId);
		return turn ? respondingTediId(turn) : null;
	}

	#ensureConversation(
		conversationId: string | null,
		firstText: string,
		now: string,
		tediId: string | null = null,
	): string {
		if (conversationId) {
			const [row] = this.#store.exec<{ id: string }>(
				"SELECT id FROM conversations WHERE id = ?",
				conversationId,
			);
			if (!row) throw new Error("Unknown conversation");
			this.#store.run(
				"UPDATE conversations SET updated_at = ?, last_turn_at = ? WHERE id = ?",
				now,
				now,
				conversationId,
			);
			return conversationId;
		}
		const id = crypto.randomUUID();
		const title = firstMessageTitle(firstText);
		this.#store.run(
			"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at) VALUES (?, ?, ?, ?, ?)",
			id,
			title,
			now,
			now,
			now,
		);
		this.#events.append(id, {
			type: "conversation.updated",
			conversationId: id,
			title,
			tediId,
		});
		return id;
	}

	#turn(turnId: string): TurnRow | undefined {
		return this.#store.exec<TurnRow>(
			"SELECT * FROM turns WHERE turn_id = ?",
			turnId,
		)[0];
	}

	#turnOutcome(row: TurnRow) {
		return {
			status: row.status,
			conversationId: row.conversation_id,
			...(row.text !== null ? { text: row.text } : {}),
			...(row.error !== null ? { error: row.error } : {}),
		};
	}

	#history(conversationId: string, limit: number): Message[] {
		return this.#turnPlanning.history(conversationId, limit);
	}

	#continuationPrompt(
		conversationId: string | null | undefined,
		turnId: string,
	) {
		return this.#turnPlanning.continuationPrompt(conversationId, turnId);
	}

	/**
	 * The sender's connection inventory, read once per turn and shared by
	 * resources.list(), available(), requestLink() and requestConnection().
	 * A failed read is not kept, so a later call in the turn may retry.
	 */
	#turnConnections(scope: WorkspaceScope, turnId: string, userId: string) {
		const key = `${turnId}:${userId}`;
		let read = this.#connectionInventories.get(key);
		if (!read) {
			const api = this.accountService();
			if (!api.availableConnections)
				return Promise.reject(new Error("Connection discovery is unavailable"));
			read = Promise.resolve(api.availableConnections({ ...scope, userId }));
			this.#connectionInventories.set(key, read);
			read.catch(() => {
				if (this.#connectionInventories.get(key) === read)
					this.#connectionInventories.delete(key);
			});
		}
		return read;
	}

	#forgetTurnConnections(turnId: string) {
		for (const key of this.#connectionInventories.keys())
			if (key.startsWith(`${turnId}:`)) this.#connectionInventories.delete(key);
	}

	/**
	 * The data a binding reads and writes. In a conversation it shows that
	 * conversation's staged changes; with `staging`, file writes only reach
	 * them.
	 */
	#dataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: TurnPolicy,
		staging?: StagedCapture,
	) {
		const port = this.#tenantDataPort(scope, actorKind, turn, policy);
		return turn
			? stagedDataPort(port, this.#staged, turn.conversationId, staging)
			: port;
	}

	#tenantDataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: Pick<TurnPolicy, "shared"> &
			Partial<Pick<TurnPolicy, "mode" | "personSent">>,
	) {
		// The person who started the turn, also when a guest tedi answers it.
		const started = turn ? this.#turn(turn.turnId) : undefined;
		return new TenantDataPort({
			...scope,
			tenant: this.db as TenantStoreDb,
			core: coreQueryDb(this.env),
			bucket: this.env.R2_BUCKET,
			workspaceFiles: this.env.SKILL_ARTIFACTS,
			actorKind,
			actingUserId: started?.actor_kind === "user" ? started.actor_id : null,
			availableConnections:
				turn && started?.actor_kind === "user"
					? () => this.#turnConnections(scope, turn.turnId, started.actor_id)
					: undefined,
			// The person sent it and nobody else can open the workspace.
			personScope: policy ? !policy.shared : false,
			approvalMode: policy?.mode,
			answeringTediId: started?.tedi_id ?? null,
			conversationId: turn?.conversationId,
			agentTurnId: turn?.turnId,
			appDraftStaged: turn
				? (draft) => {
						this.#store.put(
							`app-draft:${turn.conversationId}:${draft.proposalId}`,
							draft,
						);
						const cardKey = `app-draft-card:${draft.proposalId}`;
						if (policy?.mode !== "auto" || this.#store.get<boolean>(cardKey)) {
							this.#store.put(cardKey, true);
							this.#events.append(turn.conversationId, {
								type: "app_draft.staged",
								turnId: turn.turnId,
								draft,
							});
							return;
						}
						// In Auto the agent publishes next, so no card yet. The turn
						// shows one when it ends with this draft still unpublished.
						const openKey = `app-draft-open:${turn.turnId}`;
						this.#store.put(openKey, [
							...(this.#store.get<StagedAppDraft[]>(openKey) ?? []).filter(
								(open) => open.proposalId !== draft.proposalId,
							),
							draft,
						]);
					}
				: undefined,
			publishAppDraft: async (input) => {
				if (!turn || !started || !policy?.personSent || policy.mode !== "auto")
					throw new Error("Accept and publish this draft on its chat card.");
				const draft = await this.#knownAppDraft(scope, turn, input);
				if (
					!draft ||
					draft.appId !== input.appId ||
					draft.sequence !== input.expectedSequence
				)
					throw new Error(
						"Draft changed or was not staged by this conversation",
					);
				const published = await this.publishAppDraft({
					...input,
					...scope,
					conversationId: turn.conversationId,
					turnId: turn.turnId,
					userId: started.actor_id,
				});
				const openKey = `app-draft-open:${turn.turnId}`;
				this.#store.put(
					openKey,
					(this.#store.get<StagedAppDraft[]>(openKey) ?? []).filter(
						(open) => open.proposalId !== input.proposalId,
					),
				);
				return published;
			},
			// App steps run as the person who sent the turn; the API re-checks
			// their workspace access and the app's grants on every call.
			listAppOperations:
				turn && started?.actor_kind === "user" && policy?.personSent
					? (input) =>
							this.listAppOperations({
								...input,
								...scope,
								turnId: turn.turnId,
								userId: started.actor_id,
							})
					: undefined,
			runAppOperation:
				turn && started?.actor_kind === "user" && policy?.personSent
					? (input) =>
							this.runAppOperation({
								...input,
								...scope,
								turnId: turn.turnId,
								userId: started.actor_id,
							})
					: undefined,
			validateAppSource: (files, date) =>
				validateWorkspaceAppSource(this.env.LOADER, files, date),
			assertWorkspaceAuthority: () => this.#initializeOutputs(scope),
			commitOutput: (outputId, write) =>
				this.#projection.commitOutput(scope, outputId, write),
			commitResource: (write) => this.#projection.writeOutputs(write),
			// Saves through the API notify there; the agent's saves land here.
			notifyOutputRevision: (notice) =>
				notifyOutputRevision(
					{
						db: coreQueryDb(this.env),
						rooms: this.env.COLLAB_ROOM,
						env: this.env,
						development: this.env.ENVIRONMENT === "development",
					},
					scope,
					notice,
				),
		});
	}

	async #followFile(
		turnId: string,
		conversationId: string,
		machine: string,
		read: (active: () => boolean) => Promise<string>,
	): Promise<string> {
		const stepId = crypto.randomUUID();
		const startedAt = Date.now();

		this.#events.append(conversationId, {
			type: "step.started",
			turnId,
			stepId,
			tool: "machine.read",
			kind: "read",
			label: `Waiting for ${machine} to return the file. Check the computer for a folder access request.`,
		});
		try {
			const result = await read(
				() => this.#running.get(turnId)?.signal.aborted === false,
			);
			this.#events.append(conversationId, {
				type: "step.finished",
				turnId,
				stepId,
				status: "ok",
				durationMs: Date.now() - startedAt,
				result: boundedEventText(result, EVENT_INPUT_CHARS),
			});
			return result;
		} catch (error) {
			const message = callFailureText(error);
			this.#events.append(conversationId, {
				type: "step.finished",
				turnId,
				stepId,
				status: "error",
				durationMs: Date.now() - startedAt,
				...stepFailure(message),
			});
			return message;
		}
	}

	#emitLoopEvent(conversationId: string, turnId: string, event: LoopEvent) {
		return this.#turnExecution.emitLoopEvent(conversationId, turnId, event);
	}

	/** How long a turn waits for one code run; a test shortens it. */
	protected codeTimeoutMs(): number {
		return SANDBOX_TIMEOUT_MS;
	}

	#pickedApprovalMode(conversationId: string, userId: string) {
		return this.#policy.pickedApprovalMode(conversationId, userId);
	}

	#approvalDefaults(scope: WorkspaceScope, userId: string) {
		return this.#policy.approvalDefaults(scope, userId);
	}

	#sendCommandRules(ws: WebSocket, userId: string) {
		return this.#policy.sendCommandRules(ws, userId);
	}

	/** Remembers a person's approval mode for one conversation. */
	setApprovalMode(
		scope: WorkspaceScope,
		input: { conversationId: string; userId: string; mode: ApprovalMode },
	) {
		return this.#policy.setApprovalMode(scope, input);
	}

	/**
	 * What one turn may do, refreshed when its approval mode changes. Only a
	 * signed-in person's own message uses their mode and their computer; a turn an app, a tedi, a
	 * schedule or anyone else started asks every time and reaches no computer.
	 */
	#turnPolicy(scope: WorkspaceScope, turnId: string) {
		return this.#policy.turnPolicy(scope, turnId);
	}

	/**
	 * Who answers a person who picked nobody: the workspace's default tedi
	 * when the sender may pick it, the same rule as a picked tedi. Null when
	 * no default is set; a note when the workspace agent answers instead.
	 */
	async #defaultAnswerer(
		scope: WorkspaceScope,
		actorId: string,
	): Promise<{ tediId: string; name: string } | { note: string } | null> {
		return this.#policy.defaultAnswerer(scope, actorId);
	}

	/** The default tedi's profile, or null when it fails or is slow. */
	async #defaultTediProfile(
		scope: WorkspaceScope,
		tediId: string,
		text: string,
		personaOnly: boolean,
	): Promise<GuestProfile | null> {
		return this.#policy.defaultTediProfile(scope, tediId, text, personaOnly);
	}

	#takeGuestProfile(turnId: string): GuestProfile | undefined {
		return this.#policy.takeGuestProfile(turnId);
	}

	#guestProfile(
		scope: WorkspaceScope,
		tediId: string,
		userText: string,
		actorKind: ActorKind,
		personaOnly: boolean,
	): Promise<GuestProfile> {
		return this.#policy.guestProfile(
			scope,
			tediId,
			userText,
			actorKind,
			personaOnly,
		);
	}

	/**
	 * Whether this turn may hand the conversation on: a person sent it, not
	 * from an app, and it was not itself handed over, so a message is handed
	 * at most once.
	 */
	#mayHandOff(turnId: string): boolean {
		return this.#policy.mayHandOff(turnId);
	}

	/**
	 * The tedi, named or by id, that answers next: one the sender may pick,
	 * the same rule as a picked tedi. Throws a refusal otherwise.
	 */
	#handOffTarget(
		scope: WorkspaceScope,
		senderId: string,
		fromTediId: string | null,
		tedi: string,
	): Promise<Omit<HandOff, "note">> {
		return this.#policy.handOffTarget(scope, senderId, fromTediId, tedi);
	}

	/** The handed tedi answers the person's message in a turn of its own. */
	#startHandOff(
		scope: WorkspaceScope,
		conversationId: string,
		turnId: string,
		input: TurnRequest,
		handOff: HandOff,
	) {
		return this.#policy.startHandOff(
			scope,
			conversationId,
			turnId,
			input,
			handOff,
		);
	}

	/**
	 * Who a guest tedi's own skills and tools serve on this turn, read live,
	 * or null when the turn may not use them: only a turn a signed-in person
	 * sent to a tedi they may pick, not one an app, a tedi, a schedule or a
	 * share link started. `othersCanOpen` is the memory rule's test, negated.
	 */
	async #guestTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{ scope: GuestTurnScope; service: TediGuestService } | null> {
		return this.#policy.guestTurn(scope, turnId);
	}

	/** The guest tedi's skills and tool groups for its prompt, or null. */
	async #guestCatalog(scope: WorkspaceScope, turnId: string) {
		return this.#policy.guestCatalog(scope, turnId);
	}

	/**
	 * Hand a finished guest-tedi turn to the tedi so it learns from it. Runs
	 * after the reply was sent; the tedi's object decides whether it learns.
	 */
	#learnFromTurn(
		scope: WorkspaceScope,
		turnId: string,
		reply: { text: string; model?: string },
	) {
		return this.#turnPlanning.learnFromTurn(scope, turnId, reply);
	}

	/**
	 * Views load through the organization's own gateway app: the MCP host
	 * refuses a person's session for an app of another organization.
	 */
	async #viewAppSlug(organizationId: string): Promise<string> {
		if (this.#viewApp?.organizationId === organizationId)
			return this.#viewApp.slug;
		const gateway = (
			await getOrganizationAggregatorGateways(coreDb(this.env), [
				organizationId,
			])
		).get(organizationId);
		if (!gateway)
			throw new Error(
				"This organization has no app gateway to show views; answer in text instead",
			);
		this.#viewApp = { organizationId, slug: gateway.slug };
		return gateway.slug;
	}

	/**
	 * Every request in the workspace still waiting for a person, oldest first,
	 * as each was announced. A chat shows them all, whichever conversation
	 * asked.
	 */
	#waitingApprovals(): WaitingApproval[] {
		return this.#turnPlanning.waitingApprovals();
	}

	#plan(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
	): Promise<TurnPlan> {
		return this.#turnPlanning.plan(scope, turnId, conversationId, input);
	}

	/**
	 * Reread the published model catalog, narrowed to the organization's
	 * enabled providers, at most once a minute.
	 */
	protected refreshModelCatalog(organizationId: string): Promise<void> {
		return this.#turnExecution.refreshModelCatalog(organizationId);
	}

	protected configuredModels() {
		return this.#turnExecution.configuredModels();
	}

	/** The default for a person's chat: the organization's choice, else the platform's. */
	protected personChatModelRef(): string | undefined {
		return this.#turnExecution.personChatModelRef();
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

	/**
	 * Before a turn ends: the card for each app draft it staged in Auto and did
	 * not publish, so the person can accept or discard it from the chat.
	 */
	/**
	 * The draft a publish names, as this conversation staged it. A draft staged
	 * before chats kept draft cards has no record here, so it is read from its
	 * proposal and kept: the publish can then show its card.
	 */
	async #knownAppDraft(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		input: { appId?: unknown; proposalId?: unknown } | undefined,
	): Promise<StagedAppDraft | undefined> {
		if (typeof input?.proposalId !== "string") return undefined;
		const key = `app-draft:${turn.conversationId}:${input.proposalId}`;
		const kept = this.#store.get<StagedAppDraft>(key);
		if (kept || typeof input.appId !== "string") return kept;
		const open = await this.#dataPort(scope, "user", {
			conversationId: turn.conversationId,
			turnId: turn.turnId,
		})
			.openAppDraft(input.appId)
			.catch(() => undefined);
		if (open?.proposalId !== input.proposalId) return undefined;
		this.#store.put(key, open);
		return open;
	}

	#showOpenAppDrafts(conversationId: string, turnId: string) {
		const openKey = `app-draft-open:${turnId}`;
		const open = this.#store.get<StagedAppDraft[]>(openKey);
		if (!open) return;
		this.#store.delete(openKey);
		for (const draft of open) {
			const cardKey = `app-draft-card:${draft.proposalId}`;
			if (this.#store.get<boolean>(cardKey)) continue;
			this.#store.put(cardKey, true);
			this.#events.append(conversationId, {
				type: "app_draft.staged",
				turnId,
				draft,
			});
		}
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

	/** Whether this is the person's own private workspace; unreadable counts as no. */
	async #privateTo(scope: WorkspaceScope, userId: string) {
		return this.#policy.privateTo(scope, userId);
	}

	/** Whether nobody but this person can open the workspace, read live. */
	#onlyOpenableBy(scope: WorkspaceScope, userId: string) {
		return this.#policy.onlyOpenableBy(scope, userId);
	}

	/** The model a turn streams from; a test subclass returns a scripted one. */
	protected modelFor(plan: TurnPlan): ModelPort {
		return this.#turnExecution.modelFor(plan);
	}

	/** The model that names a new conversation; null skips naming. */
	protected titleModelFor(plan: TurnPlan): ModelPort | null {
		return this.#turnExecution.titleModelFor(plan);
	}

	#localChatModels(scope: WorkspaceScope, userId: string) {
		return this.#turnExecution.localChatModels(scope, userId);
	}

	/** Asks the sender's own computer to answer; a test subclass returns a scripted one. */
	protected runnerTurnPort(plan: TurnPlan): RunnerTurnPort {
		return this.#turnExecution.runnerTurnPort(plan);
	}

	#execute(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
		controller: AbortController,
		resumeStep?: number,
	) {
		return this.#turnExecution.execute(
			scope,
			turnId,
			conversationId,
			input,
			controller,
			resumeStep,
		);
	}

	/** Store a turn's progress at once, so a stop or crash keeps it. */
	#saveProgress(
		conversationId: string,
		turnId: string,
		progress: TurnProgress,
	) {
		return this.#turnExecution.saveProgress(conversationId, turnId, progress);
	}
}

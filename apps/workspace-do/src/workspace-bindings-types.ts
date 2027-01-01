import type { createPinHandlers } from "./workspace-socket-handlers-pins";
import type { createTediApprovalAnswers } from "./workspace-tedi-approval-answers";
import type { createWorkspaceChatManagement } from "./workspace-chat-management";
import type {
	WorkspaceConnectionSetupInput,
	WorkspaceConnectionSetupResult,
} from "@tedix/api-contract/schemas/workspace-connection-setup";
import type {
	WorkspaceGenerateImage,
	WorkspaceSaveImage,
	WorkspaceSavedImage,
} from "@tedix/api-contract/schemas/workspace-image";
import type { createWorkspaceStagedCalls } from "./workspace-staged-calls";
import type { createWorkspaceApprovals } from "./workspace-approvals";
import type {
	BindingTurn,
	HandOff,
	TurnPolicy,
	WorkspaceCodeRun,
} from "./workspace-binding-call";
import type { createWorkspaceActivity } from "./workspace-activity";
import type { TurnRow } from "./workspace-chat-rows";
import type { CommandFollowup } from "./workspace-command-summary";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
} from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	WorkspaceChatActionRequest,
	WorkspaceChatActionResult,
} from "@tedix/api-contract/schemas/workspace-chat-action";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type { Actor } from "@tedix/agent-governance/types";
import type { SqlAccountabilityAdapter } from "./accountability-adapter";
import type { SqlComplianceAdapter } from "./adapters";
import type { StagedCapture } from "./staged-changes";
import type { AvailableWorkspaceConnection } from "@tedix/api-contract/schemas/workspace-available-connections";
import type { AccountService } from "./accounts";
import type { InvestigationBlock, MachineService } from "./machine";
import type { PersonService } from "./person";
import type { TeamService } from "./team";
import type { UsageService } from "./usage-limits";
import type { SettingsService } from "./person-settings";
import type { ChatDestinationService } from "./chat";
import type { WorkspaceManagementService } from "./workspace-management";
import type { TediGuestService } from "./tedi";
import type {
	GuestBrowserViewer,
	GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { SqlMemoryAdapter } from "./memory-adapter";
import type { FetchFn } from "./web";
import type { TenantDataPort } from "./data-port-tenant";
import type { SqlEventLedger } from "./event-ledger";
import type { ActorKind, WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import type { createWorkspaceWorkCommentWatch } from "./workspace-work-comment-watch";
import type { FollowWorkReceipt } from "@tedix/api-contract/schemas/workspace-work-chat";

export interface WorkspaceBindingHost {
	turn(turnId: string): TurnRow | undefined;
	readonly codeRuns: ReadonlyMap<string, WorkspaceCodeRun>;
	readonly events: SqlEventLedger;
	readonly running: ReadonlyMap<string, AbortController>;
	readonly ctx: DurableObjectState;
	readonly memory: SqlMemoryAdapter;
	readonly env: WorkspaceEnv;
	readonly store: WorkspaceStorage;
	scheduleAlarm(due: number): Promise<void>;
	readonly compliance: SqlComplianceAdapter;
	readonly ledger: SqlAccountabilityAdapter;
	readonly activity: Pick<
		ReturnType<typeof createWorkspaceActivity>,
		"flushActivity"
	>;
	readonly viewsShown: Map<string, number>;
	readonly toolImagesShown: Map<string, number>;
	readonly stagedCalls: Pick<
		ReturnType<typeof createWorkspaceStagedCalls>,
		"expireStaged" | "stageCall"
	>;
	diagnostics(): Partial<WorkspaceLogFields>;
	readonly approvals: Pick<
		ReturnType<typeof createWorkspaceApprovals>,
		"settleApproval"
	>;
	readonly keepaliveMs: number;
	dataPort(
		scope: WorkspaceScope,
		actorKind: ActorKind,
		turn?: { conversationId: string; turnId: string },
		policy?: TurnPolicy,
		staging?: StagedCapture,
	): TenantDataPort;
	machineService(): MachineService;
	subscribeCommand(
		turn: { turnId: string; conversationId: string },
		callId: string,
		summaryLabel?: string,
		followup?: CommandFollowup,
	): Promise<void>;
	awaitTediApproval: ReturnType<
		typeof createTediApprovalAnswers
	>["awaitAnswer"];
	subscribeContinuation(
		turn: { turnId: string; conversationId: string },
		callId: string,
		kind: "checkout" | "review",
	): Promise<void>;
	combineBackgroundResults(
		turn: { turnId: string; conversationId: string },
		input: { jobs?: unknown },
	): Promise<unknown>;
	blockInvestigation(
		scope: WorkspaceScope,
		turn: { turnId: string; conversationId: string },
		actor: { userId: string; tediId: string | null },
		block: InvestigationBlock,
		offerable: boolean,
	): Promise<{ offerId?: string }>;
	followFile(
		turnId: string,
		conversationId: string,
		machine: string,
		read: (active: () => boolean) => Promise<string>,
	): Promise<string>;
	workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult>;
	workspaceWorkAction(
		input: import("@tedix/api-contract/schemas/workspace-work-action").WorkspaceWorkActionRequest,
	): Promise<unknown>;
	workspaceChatAction(
		input: WorkspaceChatActionRequest,
	): Promise<WorkspaceChatActionResult>;
	saveWorkspaceImage(input: WorkspaceSaveImage): Promise<WorkspaceSavedImage>;
	generateWorkspaceImage(
		input: WorkspaceGenerateImage,
	): Promise<WorkspaceSavedImage>;
	linkConversationWork(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		workItemId: string,
	): Promise<{ workItemId: string }>;
	followWork(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		input: { workItemId: string; expiresInHours: number },
	): Promise<FollowWorkReceipt>;
	unfollowWork(
		turn: { conversationId: string; turnId: string },
		workItemId: string,
	): { cancelled: boolean };
	workCommentWatch: Pick<
		ReturnType<typeof createWorkspaceWorkCommentWatch>,
		"register" | "cancel"
	>;
	turnConnections(
		scope: WorkspaceScope,
		turnId: string,
		userId: string,
	): Promise<AvailableWorkspaceConnection[]>;
	accountService(): AccountService;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	connectionSetup(
		input: WorkspaceConnectionSetupInput,
	): Promise<WorkspaceConnectionSetupResult>;
	personService(): PersonService;
	usageService(): UsageService;
	settingsService(): SettingsService;
	teamService(): TeamService;
	guestTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{ scope: GuestTurnScope; service: TediGuestService } | null>;
	browserViewer(
		scope: WorkspaceScope,
		senderId: string,
		turnId: string,
		conversationId: string,
		approvalRequestId?: string,
	): GuestBrowserViewer;
	mayHandOff(turnId: string): boolean;
	handOffTarget(
		scope: WorkspaceScope,
		senderId: string,
		fromTediId: string | null,
		tedi: string,
	): Promise<Omit<HandOff, "note">>;
	startChatPart(
		scope: WorkspaceScope,
		turn: { turnId: string; conversationId: string },
		input: { tedi: string; part: string },
	): Promise<{ name: string }>;
	chatDestinationService(): ChatDestinationService;
	workspaceManagementService(): WorkspaceManagementService;
	messagePins(): Pick<ReturnType<typeof createPinHandlers>, "list" | "change">;
	chatManagement: Pick<
		ReturnType<typeof createWorkspaceChatManagement>,
		"listChats" | "organizeChat"
	>;
	pinConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; pinned: boolean },
	): void;
	conversationRow(conversationId: string): void;
	webFetch(): FetchFn | undefined;
	viewAppSlug(organizationId: string): Promise<string>;
	turnPolicy(scope: WorkspaceScope, turnId: string): Promise<TurnPolicy>;
	knownAppDraft(
		scope: WorkspaceScope,
		turn: { conversationId: string; turnId: string },
		input: { appId?: unknown; proposalId?: unknown } | undefined,
	): Promise<StagedAppDraft | undefined>;
	describeAppDraft(
		scope: WorkspaceScope,
		turn: { conversationId: string },
		draft: StagedAppDraft,
		summary: string,
	): Promise<void>;
}

export interface WorkspaceBindingContext {
	scope: WorkspaceScope;
	turn: BindingTurn;
	policy: TurnPolicy;
	data: TenantDataPort;
	started: TurnRow | undefined;
	accountActor: Actor | undefined;
	codeRun: WorkspaceCodeRun | undefined;
	approvalRequestId: string | undefined;
}

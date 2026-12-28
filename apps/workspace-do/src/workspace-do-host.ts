import type {
	WorkspaceConnectionSetupInput,
	WorkspaceConnectionSetupResult,
} from "@tedix/api-contract/schemas/workspace-connection-setup";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type {
	AppOperations,
	WorkspaceListAppOperations,
	WorkspaceRunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import type {
	WorkspaceDiscardAppDraft,
	WorkspacePublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type { WorkspaceChangeInput } from "@tedix/api-contract/schemas/workspace-feed";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
} from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	WorkspaceChatActionRequest,
	WorkspaceChatActionResult,
} from "@tedix/api-contract/schemas/workspace-chat-action";
import type {
	WorkspaceGenerateImage,
	WorkspaceSaveImage,
	WorkspaceSavedImage,
} from "@tedix/api-contract/schemas/workspace-image";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { OutputTransferResult } from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type {
	TenantStoreImportBatch,
	TenantStoreImportResult,
} from "@tedix/db/tenant-store/store";
import type { AccountService } from "./accounts";
import type { ChangeRecordQuery } from "./accountability-adapter";
import type { ChatDestinationService } from "./chat";
import type { WorkspaceManagementService } from "./workspace-management";
import type { TurnRequest, WorkspaceScope } from "./env";
import type { MachineService } from "./machine";
import type { ModelPort } from "./model";
import type {
	BackgroundModelRoute,
	WorkspaceModelChoice,
} from "./model-catalog";
import type { PersonService } from "./person";
import type { TeamService } from "./team";
import type { UsageService } from "./usage-limits";
import type { SettingsService } from "./person-settings";
import type { RunnerTurnPort } from "./runner-model";
import type { FetchFn } from "./web";
import type { WireEvent } from "./wire-events";
import type { WorkspaceUsage } from "./workspace-activity-projection";
import type { TurnRow } from "./workspace-chat-rows";
import type { CreatedApp } from "./data-port";
import type { TurnPlan } from "./workspace-plan-types";
import type { ApprovalResult, TurnStatus } from "./workspace-rpc";

/** Methods are bound by WorkspaceDO so subclass overrides take effect. */
export interface WorkspaceDoHost {
	sendTurn(
		scope: WorkspaceScope,
		input: TurnRequest,
		displayText?: string,
	): Promise<{
		turnId: string;
		conversationId: string;
		seq: number;
		queued?: true;
	}>;
	awaitTurn(
		scope: WorkspaceScope,
		turnId: string,
		timeoutMs: number,
	): Promise<{
		status: TurnStatus;
		conversationId: string;
		text?: string;
		error?: string;
	}>;
	cancelTurn(
		scope: WorkspaceScope,
		turnId: string,
		replyThroughSeq?: number,
	): Promise<boolean>;
	readChangeRecords(
		scope: WorkspaceScope,
		query?: ChangeRecordQuery,
	): Promise<ChangeRecord[]>;
	readEvents(
		scope: WorkspaceScope,
		input?: { conversationId?: string | null; after?: number; limit?: number },
	): WireEvent[];
	renameConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; title: string },
	): void;
	archiveConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; archived: boolean },
	): void;
	deleteConversation(scope: WorkspaceScope, conversationId: string): void;
	decideApprovals(
		scope: WorkspaceScope,
		input: {
			approvalIds: string[];
			decision: "approve" | "deny";
			by: string;
			note?: string;
			alwaysAllow?: true;
		},
	): Promise<ApprovalResult[]>;
	setApprovalMode(
		scope: WorkspaceScope,
		input: { conversationId: string; userId: string; mode: ApprovalMode },
	): Promise<{ mode: ApprovalMode; highest: ApprovalMode }>;
	listConversationTurnIds(
		scope: WorkspaceScope,
		conversationId: string,
	): string[];
	transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	): Promise<OutputTransferResult>;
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
	configuredModels(): WorkspaceModelChoice[];
	personChatModelRef(): string | undefined;
	webFetch(): FetchFn | undefined;
	accountService(): AccountService;
	excludedWorkspaceWorkProject(input: {
		organizationId: string;
		viewerRole: string;
		tediId?: string | null;
	}): Promise<string | undefined>;
	machineService(): MachineService;
	connectionSetup(
		input: WorkspaceConnectionSetupInput,
	): Promise<WorkspaceConnectionSetupResult>;
	personService(): PersonService;
	usageService(): UsageService;
	settingsService(): SettingsService;
	teamService(): TeamService;
	chatDestinationService(): ChatDestinationService;
	workspaceManagementService(): WorkspaceManagementService;
	workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult>;
	workspaceChatAction(
		input: WorkspaceChatActionRequest,
	): Promise<WorkspaceChatActionResult>;
	publishAppDraft(input: WorkspacePublishAppDraft): Promise<CreatedApp>;
	discardAppDraft(input: WorkspaceDiscardAppDraft): Promise<void>;
	workspaceWorkAction(
		input: import("@tedix/api-contract/schemas/workspace-work-action").WorkspaceWorkActionRequest,
	): Promise<unknown>;
	saveWorkspaceImage(input: WorkspaceSaveImage): Promise<WorkspaceSavedImage>;
	generateWorkspaceImage(
		input: WorkspaceGenerateImage,
	): Promise<WorkspaceSavedImage>;
	listAppOperations(input: WorkspaceListAppOperations): Promise<AppOperations>;
	runAppOperation(
		input: WorkspaceRunAppOperation,
	): Promise<{ result: unknown }>;
	modelFor(plan: TurnPlan): ModelPort;
	titleModelFor(plan: TurnPlan): Promise<ModelPort | null>;
	backgroundModelRoute(
		organizationId: string,
	): Promise<BackgroundModelRoute | null>;
	backgroundModel(plan: TurnPlan, route: BackgroundModelRoute): ModelPort;
	runnerTurnPort(plan: TurnPlan): RunnerTurnPort;
}

import type { WorkspaceChatAttentionAction } from "@tedix/api-contract/schemas/workspace-chat-attention";
import { CallNotApplied } from "./call-failure";
import type {
	WorkspaceGenerateImage,
	WorkspaceSaveImage,
	WorkspaceSavedImage,
} from "@tedix/api-contract/schemas/workspace-image";
import type {
	WorkspaceFileAction,
	WorkspaceFileActionResult,
} from "@tedix/api-contract/schemas/workspace-file-action";
import type { WorkspaceConnectionSetupAction } from "@tedix/api-contract/schemas/workspace-connection-setup";
import type { WorkspaceChatActionName } from "@tedix/api-contract/schemas/workspace-chat-action";
import type { AvailableWorkspaceConnection } from "@tedix/api-contract/schemas/workspace-available-connections";
/**
 * The objects the sandbox `env` exposes. Each is a plain object over the
 * data port, then wrapped with `wrapBinding`, so every call is checked,
 * executed and written to the change record exactly as a gateway tool call
 * would be. Nothing here knows about the model or the Durable Object.
 */
import type {
	AccountabilityAdapter,
	Actor,
	ChangeRecord,
	ComplianceAdapter,
	Source,
} from "@tedix/agent-governance/types";
import { wrapBinding } from "@tedix/agent-governance/wrap-binding";
import {
	type WorkspaceChatDriveInput,
	type WorkspaceChatDriveResult,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import type {
	FollowWorkReceipt,
	TrackWorkDraft,
	WorkCommentWatchReceipt,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkspaceWorkInboxInput } from "@tedix/api-contract/schemas/workspace-work-inbox";
import type { UsageLimitsLink } from "./usage-limits";
import type { BindingName } from "./binding-names";
import type { FileReference } from "./attachments";
import { buildMemoryBinding } from "./memory-binding";
import type { SqlMemoryAdapter } from "./memory-adapter";
import { buildSheetBinding } from "./sheet-binding";
import { buildPresentationBinding } from "./presentation-bindings";
import { buildView, type ShownView } from "./views";
import type { ToolImage } from "./tool-images";
import type { WebPort } from "./web";
import type { workspaceAccounts } from "./accounts";
import type { workspaceMachine } from "./machine";
import type { workspaceTeam } from "./team";
import type { ReadOnlyCommandPattern } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { workspacePerson } from "./person";
import type {
	ownPriorities,
	PrioritiesInput,
	savePriorities,
} from "./person-priorities";
import type { personSettings } from "./person-settings";
import type { workspaceTedi } from "./tedi";
import type { workspaceChat } from "./chat";
import type { chatSchedules } from "./chat-schedules";
import {
	buildWorkspaceManagementBinding,
	type WorkspaceManagementService,
} from "./workspace-management";
import type { WorkspaceManagementAction } from "@tedix/api-contract/schemas/workspace-management";
import type { WorkspaceDataPort, WorkspaceRunPort } from "./data-port";
import { buildAppsBinding } from "./bindings/apps";
import { buildConnectionsBinding } from "./bindings/connections";
import { buildChatActions } from "./bindings/chat-actions";
import { bindingCommon } from "./bindings/common";
import { buildFolderBinding, type FolderPort } from "./bindings/folder";
import { buildOutputsBindings } from "./bindings/outputs";
import {
	buildAccountsBinding,
	buildResourcesBinding,
} from "./bindings/resources";
import { buildWorkAndRunsBindings } from "./bindings/work-and-runs";

export interface BindingDeps {
	data: WorkspaceDataPort;
	createTaskResult?: (
		input: Parameters<WorkspaceDataPort["createOutput"]>[0],
		expectedVersion?: number,
	) => ReturnType<WorkspaceDataPort["createOutput"]>;
	/** Named template, app run, file comment and website actions. Absent unless a person sent the turn. */
	chatAction?: {
		/** Refuses an action this workspace's chat may not use at all. */
		check(action: WorkspaceChatActionName): Promise<void>;
		/** Names what the action would change; refuses one that cannot run. */
		describe(
			action: WorkspaceChatActionName,
			input: Record<string, unknown>,
		): Promise<string | null>;
		run(
			action: WorkspaceChatActionName,
			input: Record<string, unknown>,
		): Promise<unknown>;
	};
	fileAction?: (
		action: WorkspaceFileAction,
	) => Promise<WorkspaceFileActionResult>;
	chatFile?: (resourceId: string) => Promise<{
		resourceId: string;
		workspaceId: string;
		filename: string;
		chat: { conversationId: string; seq: number };
	} | null>;
	openWorkFile?: (input: {
		workItemId: string;
		fileId: string;
	}) => Promise<unknown>;
	viewOutputImage?: (outputId: string, file: FileReference) => Promise<void>;
	/** Shows a workspace picture file in the running turn's answer; throws past the turn's limit. */
	showOutputImage?: (
		output: { outputId: string; title: string },
		file: FileReference,
	) => Promise<void>;
	/** Saves picture bytes as a workspace file as the person who sent the turn. */
	saveImage?: (input: {
		title: string;
		mimeType: WorkspaceSaveImage["mimeType"];
		dataBase64: string;
	}) => Promise<WorkspaceSavedImage>;
	/** Generates a picture on Google's image model and saves it as a workspace file. */
	generateImage?: (input: {
		title: string;
		prompt: string;
		aspectRatio?: WorkspaceGenerateImage["aspectRatio"];
	}) => Promise<WorkspaceSavedImage>;
	screenshotLink?: (attachmentId: string) => Promise<string>;
	runs?: WorkspaceRunPort;
	linkWork?: (workItemId: string) => Promise<{ workItemId: string }>;
	followWork?: (input: unknown) => Promise<FollowWorkReceipt>;
	unfollowWork?: (input: unknown) => { cancelled: boolean };
	watchWorkComment?: (input: unknown) => Promise<WorkCommentWatchReceipt>;
	cancelWorkCommentWatch?: (input: unknown) => { cancelled: boolean };
	offerWork?: (draft: TrackWorkDraft) => { offerId: string };
	compliance: ComplianceAdapter;
	accountability: AccountabilityAdapter;
	memory?: SqlMemoryAdapter;
	memoryMode?: () => Promise<ReturnType<SqlMemoryAdapter["memoryMode"]>>;
	actor: Actor;
	source: Source;
	onRecorded?: (record: ChangeRecord) => void;
	/** Puts a view in the running turn's answer; throws past the turn's limit. */
	showView?: (view: ShownView) => void;
	/** Shows pictures an app step returned in the running turn's answer; absent outside a chat turn. */
	showToolImages?: (images: ToolImage[]) => void;
	/** The workspace organization's gateway app, which serves its views. */
	viewAppSlug?: () => Promise<string>;
	/** Direct messages only: the sender's workspaces, changed as that person. */
	manageWorkspace?: (
		action: WorkspaceManagementAction,
	) => ReturnType<WorkspaceManagementService["manageWorkspace"]>;
	/** Web page reads for the running conversation; absent outside a chat turn. */
	web?: WebPort;
	/** Shows a "Connect" card in the running turn's answer; absent outside a chat turn. */
	requestConnection?: (request: ConnectionRequest) => void;
	/** The sender's connection inventory, read at most once per turn. */
	availableConnections?: () => Promise<AvailableWorkspaceConnection[]>;
	requestLink?: (request: {
		connections: AvailableWorkspaceConnection[];
		reason: string;
	}) => void;
	scheduleRegistered?: (run: {
		gadgetId: string;
		triggerId: string;
		name: string;
	}) => void;
	accounts?: ReturnType<typeof workspaceAccounts>;
	/** Absent unless a signed-in person sent the turn in a workspace only they can open. */
	connectionSetup?: (call: WorkspaceConnectionSetupAction) => Promise<unknown>;
	drive?: (
		request: WorkspaceChatDriveInput["request"],
	) => Promise<WorkspaceChatDriveResult>;
	accountActor?: Actor;
	connectedAccountActor?: Actor;
	/** Absent unless a signed-in person sent the turn themself. */
	machine?: ReturnType<typeof workspaceMachine>;
	/** Why `machine` is absent, when it is not the default reason. */
	machineUnavailable?: string;
	/** Other people can open the workspace: a computer read waits for the sender. */
	computerReadsAsk?: boolean;
	/**
	 * Command shapes that only read. Set only on a turn the signed-in person
	 * sent in a workspace nobody else can open; a matching command on their
	 * own computer then counts as a read.
	 */
	readOnlyCommands?: readonly ReadOnlyCommandPattern[];
	/** The turn runs in Read only: nothing that changes anything runs. */
	readOnly?: boolean;
	/** The folder the person chose. Only "Tedix on this Mac" has one. */
	folder?: FolderPort;
	/** Absent unless a signed-in person sent the turn themself. */
	person?: ReturnType<typeof workspacePerson>;
	/** The sender's saved priorities. Absent unless they sent the turn. */
	priorities?: () => ReturnType<typeof ownPriorities>;
	/** Saves the sender's current priorities. Absent unless they sent the turn. */
	savePriorities?: (
		input: PrioritiesInput,
	) => ReturnType<typeof savePriorities>;
	/** Absent unless a signed-in person sent the turn themself. */
	organizationRead?: (
		read: import("@tedix/api-contract/schemas/workspace-organization").OrganizationRequest["read"],
	) => Promise<unknown>;
	diagnosticsRead?: (
		read: import("@tedix/api-contract/schemas/workspace-diagnostics").DiagnosticsRequest["read"],
	) => Promise<unknown>;
	usageLimits?: () => Promise<UsageLimitsLink>;
	/** The sender's settings. Absent unless they sent the turn in their private workspace. */
	settings?: ReturnType<typeof personSettings>;
	workInbox?: (request: WorkspaceWorkInboxInput) => Promise<unknown>;
	workInboxSender?: Pick<
		WorkspaceWorkInboxInput,
		"organizationId" | "workspaceId" | "senderSubject"
	>;
	/** Absent unless a signed-in person sent the turn to a guest tedi. */
	tedi?: ReturnType<typeof workspaceTedi>;
	/** The exact browser call being replayed after its chat card was approved. */
	browserApprovalId?: string;
	/** Work, project and schedule changes as the person who sent the turn. */
	workAction?: (
		action: import("@tedix/api-contract/schemas/workspace-work-action").WorkspaceWorkAction,
	) => Promise<unknown>;
	/** Absent unless a signed-in person sent the turn and it was not handed over. */
	chat?: ReturnType<typeof workspaceChat>;
	/** Team, tedi and skill actions, for the same direct messages. */
	team?: ReturnType<typeof workspaceTeam>;
	/** Pinned messages of this chat, for a direct message. */
	messagePins?: {
		list(): Promise<unknown>;
		pin(input: unknown): Promise<{ id: string }>;
		unpin(id: unknown): Promise<{ unpinApplied: boolean }>;
	};
	/** Direct messages in a workspace only the sender can open. */
	chatManagement?: {
		listChats(input?: unknown): Promise<
			Array<{
				id: string;
				title: string | null;
				current: boolean;
				pinned: boolean;
				archived: boolean;
			}>
		>;
		organize(
			input: unknown,
		): Promise<{ id: string; action: string; title?: string }>;
		groups(): Promise<
			Array<{
				id: string;
				name: string;
				chats: Array<{ id: string; title: string | null }>;
				chatsElsewhere: number;
			}>
		>;
		changeGroups(input: unknown): Promise<unknown>;
		list(): Promise<
			Array<{ id: string; title: string | null; current: boolean }>
		>;
		unpin(id: unknown): Promise<{ unpinApplied: boolean }>;
		attention(
			type: WorkspaceChatAttentionAction["type"],
			input?: unknown,
		): Promise<unknown>;
	};
	chatSchedules?: ReturnType<typeof chatSchedules>;
}

/** What the chat needs to show a "Connect" card. It names no person. */
export interface ConnectionRequest {
	resourceId: string;
	resourceName: string;
	providerId: string;
	service: string;
	connectionScope: "personal" | "organization";
	reason?: string;
	reconnect?: true;
	resumeRead?: true;
	connectionInstanceId?: string;
}

export function buildWorkspaceBindings(
	deps: BindingDeps,
): Record<BindingName, object> {
	const common = bindingCommon(deps);
	const views = {
		show: async (input: unknown) => {
			if (!deps.showView || !deps.viewAppSlug)
				throw new CallNotApplied("Views need a running chat turn");
			const view = buildView(
				input,
				crypto.randomUUID(),
				await deps.viewAppSlug(),
			);
			deps.showView(view);
			return { viewId: view.viewId, shown: true as const };
		},
	};

	const outputs = buildOutputsBindings(deps);
	return {
		folder: buildFolderBinding(deps),
		memory: buildMemoryBinding(deps),
		views: wrapBinding(views, {
			...common,
			resource: "view",
			methods: { show: { riskTier: "read", blastRadius: "none" } },
		}),
		sheets: buildSheetBinding(deps),
		presentations: buildPresentationBinding(deps),
		...outputs,
		outputs: {
			...outputs.outputs,
			...buildChatActions(deps, "outputs", "output"),
		},
		apps: {
			...buildAppsBinding(deps),
			...buildChatActions(deps, "apps", "app"),
		},
		blueprints: buildChatActions(deps, "blueprints", "blueprint"),
		sites: buildChatActions(deps, "sites", "site"),
		sharing: buildChatActions(deps, "sharing", "share"),
		resources: buildResourcesBinding(deps),
		workspaces: buildWorkspaceManagementBinding(deps, common),
		accounts: buildAccountsBinding(deps),
		connections: buildConnectionsBinding(deps),
		...buildWorkAndRunsBindings(deps),
	};
}

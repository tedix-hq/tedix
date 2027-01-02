import type { createWorkspaceConversationHistory } from "./workspace-conversation-history";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import type { createWorkspaceGuestProfile } from "./workspace-guest-profile";
import type { createWorkspaceApprovals } from "./workspace-approvals";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";
import type { createWorkspaceActivity } from "./workspace-activity";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspacePersonChats } from "./workspace-person-chats";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceSession } from "./session-access";
import type { WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import type { ClientFrame } from "./wire-client-frames";
import type {
	ConversationSummary,
	WaitingApproval,
} from "./wire-control-frames";
import type { UsageTotals, WireEvent } from "./wire-events";
import type { WorkspaceDoHost } from "./workspace-do-host";
import type { WorkspaceModelChoice } from "./model-catalog";

/** The verified principal kept on a socket, and the chat it follows. */
export type WorkspaceSocketAttachment = WorkspaceSession & {
	conversationId: string | null;
	/** The chat sent while the socket opened, until its own subscribe arrives. */
	openedConversationId?: string | null;
};

export interface WorkspaceSocketHost {
	readonly diagnostics: (
		more?: () => Partial<WorkspaceLogFields>,
	) => Partial<WorkspaceLogFields>;
	readonly renameConversation: WorkspaceDoHost["renameConversation"];
	readonly regenerateTitle: (
		scope: WorkspaceScope,
		input: { conversationId: string; userId: string },
	) => Promise<string>;
	readonly pinConversation: (
		scope: WorkspaceScope,
		{
			conversationId,
			pinned,
		}: {
			conversationId: string;
			pinned: boolean;
		},
	) => void;
	readonly archiveConversation: WorkspaceDoHost["archiveConversation"];
	readonly setConversationState: (
		scope: WorkspaceScope,
		userId: string,
		input: { conversationId: string; change: WorkspaceChatStateChange },
	) => void;
	readonly deleteConversation: WorkspaceDoHost["deleteConversation"];
	readonly activity: Pick<
		ReturnType<typeof createWorkspaceActivity>,
		"serializeActivity"
	>;
	readonly personChats: Pick<
		ReturnType<typeof createWorkspacePersonChats>,
		"flushPersonChats" | "markPersonChats" | "flushPersonChatsSoon"
	>;
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly bindScope: (scope: WorkspaceScope) => void;
	readonly store: WorkspaceStorage;
	readonly sendTurn: WorkspaceDoHost["sendTurn"];
	readonly awaitTurn: WorkspaceDoHost["awaitTurn"];
	readonly readChangeRecords: WorkspaceDoHost["readChangeRecords"];
	readonly readEvents: WorkspaceDoHost["readEvents"];
	readonly guestTurn: ReturnType<
		typeof createWorkspaceGuestProfile
	>["guestTurn"];
	readonly conversationRecipientTurn: (
		conversationId: string,
	) => TurnRow | undefined;
	readonly conversationTurnSentBy: (
		conversationId: string,
		userId: string,
	) => TurnRow | undefined;
	readonly conversationModel: (
		conversationId: string,
	) => { modelId: string; ownModel?: true } | null;
	readonly approvals: Pick<
		ReturnType<typeof createWorkspaceApprovals>,
		"approveAllLike"
	>;
	readonly decideApprovals: WorkspaceDoHost["decideApprovals"];
	readonly sendCommandRules: (ws: WebSocket, userId: string) => void;
	readonly trackWork: (
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "track_work" }>,
		userId: string,
	) => Promise<void>;
	readonly linkedWorkRecipient: (
		session: WorkspaceSession,
		conversationId: string,
		workItemId: string,
	) => Promise<string | null>;
	readonly selectInvestigationOffer: (
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "select_investigation_offer" }>,
		userId: string,
	) => Promise<void>;
	readonly reconcileConversationWork: (
		scope: WorkspaceScope,
		conversationId: string,
	) => Promise<void>;
	readonly cancelTurn: WorkspaceDoHost["cancelTurn"];
	forkChat(conversationId: string): string;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"changeQueuedMessage"
	>;
	readonly runningTurnIn: (conversationId: string) => TurnRow | undefined;
	readonly scheduleAlarm: (due: number) => Promise<void>;
	readonly projection: Pick<
		ReturnType<typeof createWorkspaceOutputProjection>,
		"readStagedOutput"
	>;
	readonly events: Pick<
		SqlEventLedger,
		| "historyPage"
		| "ofTurn"
		| "latestSeq"
		| "usageByConversation"
		| "replayPage"
	>;
	readonly visibleChatEvents: (
		session: WorkspaceSession,
		events: WireEvent[],
	) => Promise<WireEvent[]>;
	readonly withTurnAuthors: (event: WireEvent) => WireEvent;
	readonly setApprovalMode: WorkspaceDoHost["setApprovalMode"];
	readonly approvalDefaults: (
		scope: WorkspaceScope,
		userId: string,
		conversationId: string | null,
	) => Promise<{
		mode: ApprovalMode;
		highest: ApprovalMode;
	}>;
	readonly localChatModels: (
		scope: WorkspaceScope,
		userId: string,
	) => Promise<WorkspaceModelChoice[]>;
	readonly refreshModelCatalog: (organizationId: string) => Promise<void>;
	readonly rewindConversation: ReturnType<
		typeof createWorkspaceConversationHistory
	>["rewindConversation"];
	readonly forkConversation: ReturnType<
		typeof createWorkspaceConversationHistory
	>["forkConversation"];
	readonly listConversations: (
		usage: Map<string, UsageTotals>,
		archived?: boolean,
		before?: { pinned: boolean; at: string; id: string },
		limit?: number,
		id?: string,
	) => ConversationSummary[];
	readonly waitingApprovals: () => WaitingApproval[];
	readonly configuredModels: () => WorkspaceModelChoice[];
	readonly onlyOpenableBy: (
		scope: WorkspaceScope,
		userId: string,
	) => Promise<boolean>;
	readonly deciding: Pick<Map<string, Promise<void>>, "has">;
	readonly turn: (turnId: string) => TurnRow | undefined;
}

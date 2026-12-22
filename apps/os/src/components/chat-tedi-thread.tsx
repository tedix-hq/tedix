import "./chat-tedi-thread.css";
import { useQuery } from "@tanstack/react-query";
import { mayPickWorkspaceTedi } from "@tedix/api-contract/utils/workspace-guest-tedi";
import { useCallback, useEffect, useState } from "react";
import { chatComposerPlaceholder } from "@/components/chat-composer-options";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { ChatWorkspacePicker } from "@/components/chat-workspace-picker";
import { WorkspaceChat } from "@/components/workspace-chat";
import { isTediId, tediDetailQueryOptions } from "@/lib/query-options/tedis";
import {
	workspaceDetailQueryOptions,
	workspacePresenceQueryOptions,
} from "@/lib/query-options/workspaces";
import { useChatTediPreference } from "@/lib/use-chat-model-preference";
import { usePickableTedis, useTediName } from "@/lib/use-tedi-names";
import { useWorkspaceChat } from "@/lib/use-workspace-chat";
import { useWorkspaceUnread } from "@/lib/workspace-unread";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { StartSideChat } from "./start-side-chat-button";

/**
 * A /chat conversation on the workspace path: the workspace chat of the
 * person's private workspace, so the reply streams over one open connection
 * with its steps, approvals, queued messages, stop and run cards. A picked
 * tedi answers every message; with none picked the workspace's own answerer
 * replies.
 */
/** What an empty chat offers to ask, away from any one workspace. */
const CHAT_STARTERS = [
	{ label: "Plan my week", text: "Plan my week: " },
	{ label: "Draft an email…", text: "Draft an email to " },
	{ label: "Make a sheet to track…", text: "Make a sheet to track " },
];

export function ChatTediThread({
	workspaceId,
	defaultWorkspace,
	draftScope,
	autoFocusComposer,
	visible,
	onChooseWorkspace,
	conversationId,
	briefRecipient,
	onOpenList,
	onStartSideChat,
	onFreshChat,
	onSelectConversation,
	onConversationCreated,
	onConversations,
}: {
	workspaceId: string;
	draftScope: string;
	autoFocusComposer: boolean;
	visible: boolean;
	defaultWorkspace: {
		id: string;
		name: string;
		ownerUserId: string | null;
	} | null;
	onChooseWorkspace: (workspaceId: string) => void;
	/** The workspace's own conversation id; null before the first message. */
	conversationId: string | null;
	briefRecipient?: { tediId: string | null | undefined };
	onOpenList: () => void;
	onStartSideChat?: StartSideChat;
	onFreshChat: (tediId: string | null | undefined) => void;
	onSelectConversation: (conversationId: string | null) => void;
	onConversationCreated: (conversationId: string) => void;
	onConversations: (conversations: readonly ConversationSummary[]) => void;
}) {
	const tedis = usePickableTedis(defaultWorkspace?.ownerUserId ?? undefined);
	const preference = useChatTediPreference();
	const [caughtUp, setCaughtUp] = useState<CaughtUpChat | null>(null);
	const { firstUnread } = useWorkspaceUnread(workspaceId, {
		enabled: conversationId !== null,
		viewing: {
			conversationId: visible ? conversationId : null,
			chatCaughtUp:
				caughtUp?.workspaceId === workspaceId &&
				caughtUp.conversationId === conversationId,
		},
	});
	const [selection, setSelection] = useState<{
		conversationId: string | null;
		tediId: string | null;
	} | null>(null);
	const picked =
		selection?.conversationId === conversationId ? selection : null;
	if (selection && !picked) setSelection(null);
	const [conversations, setConversations] = useState<
		readonly ConversationSummary[]
	>([]);
	const carriedTediId = picked ? null : briefRecipient?.tediId;
	const checkTedi = isTediId(carriedTediId);
	const carriedTedi = useQuery({
		...tediDetailQueryOptions(carriedTediId ?? ""),
		enabled: checkTedi,
	});
	const checkOwner = checkTedi && carriedTedi.data?.scope === "personal";
	const presence = useQuery({
		...workspacePresenceQueryOptions(workspaceId),
		enabled: checkOwner,
	});
	const checkingRecipient =
		(checkTedi && (carriedTedi.isPending || carriedTedi.isFetching)) ||
		(checkOwner && (presence.isPending || presence.isFetching));
	const carriedRecipient = checkingRecipient
		? undefined
		: checkTedi &&
			  carriedTedi.isSuccess &&
			  mayPickWorkspaceTedi(carriedTedi.data, presence.data?.userId)
			? carriedTediId
			: null;
	const recipientUnavailable =
		!picked &&
		briefRecipient !== undefined &&
		briefRecipient.tediId !== null &&
		carriedRecipient === null;
	const draftRecipient = briefRecipient ? carriedRecipient : preference.value;
	const conversation = conversations.find((row) => row.id === conversationId);
	const savedRecipient = conversationId ? conversation?.tediId : draftRecipient;
	const tediId = picked ? picked.tediId : savedRecipient;
	const useWorkspaceDefault = !picked && !!conversation && tediId == null;
	const workspace = useQuery({
		...workspaceDetailQueryOptions(workspaceId),
		enabled: useWorkspaceDefault,
		staleTime: 60_000,
	});
	const displayedTediId = useWorkspaceDefault
		? workspace.data?.workspace.defaultTediId
		: tediId;
	const explicitRecipient = picked
		? picked.tediId
		: conversationId
			? undefined
			: draftRecipient;
	const loadingRecipient =
		!picked &&
		(conversationId
			? !conversation || (useWorkspaceDefault && workspace.isPending)
			: briefRecipient
				? checkingRecipient
				: !preference.settled);
	const pick = (id: string | null) => {
		setSelection({ conversationId, tediId: id });
		preference.save(id);
	};
	const reportConversations = useCallback(
		(conversations: readonly ConversationSummary[]) => {
			setConversations(conversations);
			onConversations(conversations);
		},
		[onConversations],
	);
	const name =
		useTediName(displayedTediId ?? null) ??
		(displayedTediId
			? "Tedi"
			: loadingRecipient
				? "Loading recipient…"
				: "Workspace agent");
	return (
		<div
			className="chat-tedi-thread"
			data-new-chat={conversationId === null ? "" : undefined}
			data-testid="chat-tedi-thread"
		>
			{recipientUnavailable && (
				<Alert
					className="workspace-chat-notice"
					role="status"
					variant="warning"
					description="The previous tedi is unavailable. This chat will use the Workspace agent unless you choose another tedi."
				/>
			)}
			<WorkspaceChat
				workspaceId={workspaceId}
				conversationId={conversationId}
				listOpen={false}
				onOpenList={onOpenList}
				onStartSideChat={onStartSideChat}
				onFreshChat={() => onFreshChat(tediId)}
				onSelectConversation={onSelectConversation}
				onConversationCreated={(id) => {
					if (picked) setSelection({ ...picked, conversationId: id });
					onConversationCreated(id);
				}}
				onConversations={reportConversations}
				autoFocusComposer={autoFocusComposer}
				firstUnread={firstUnread}
				onCaughtUp={setCaughtUp}
				embedded
				tediId={explicitRecipient ?? null}
				useWorkspaceAgent={explicitRecipient === null}
				loadingRecipient={!conversationId && loadingRecipient}
				modelDefault="personChat"
				placeholder={chatComposerPlaceholder(conversationId !== null)}
				emptyText="Ask a question, or ask for a doc, sheet or deck."
				// Outside a workspace: nothing here is "this workspace".
				starters={CHAT_STARTERS}
				composerLabel="Message Tedix"
				draftScope={draftScope}
				composerSlot={(canChooseWorkspace) => (
					<>
						<ChatWorkspacePicker
							workspaceId={workspaceId}
							conversationId={conversationId}
							defaultWorkspace={defaultWorkspace}
							onChooseWorkspace={onChooseWorkspace}
							canChooseWorkspace={canChooseWorkspace}
						/>
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										type="button"
										size="sm"
										variant="ghost"
										className="workspace-chat-meta-button"
										aria-label={loadingRecipient ? name : `Send to ${name}`}
									>
										<span className="truncate">{name}</span>
									</Button>
								}
							/>
							<DropdownMenuContent>
								<DropdownMenuItem onClick={() => pick(null)}>
									Workspace agent
								</DropdownMenuItem>
								{tedis.map((tedi) => (
									<DropdownMenuItem key={tedi.id} onClick={() => pick(tedi.id)}>
										{tedi.name}
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					</>
				)}
			/>
		</div>
	);
}

/**
 * Keeps the /chat list's rows for these chats current while none of them is
 * open: one quiet connection that follows no conversation.
 */
export function ChatTediListFeed({
	workspaceId,
	onConversations,
}: {
	workspaceId: string;
	onConversations: (conversations: readonly ConversationSummary[]) => void;
}) {
	const { conversations } = useWorkspaceChat(workspaceId, null).snapshot.state;
	useEffect(() => {
		onConversations(conversations);
	}, [onConversations, conversations]);
	return null;
}

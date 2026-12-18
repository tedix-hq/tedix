import "./chat-tedi-thread.css";
import { useCallback, useEffect, useState } from "react";
import { chatComposerPlaceholder } from "@/components/chat-composer-options";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { ChatWorkspacePicker } from "@/components/chat-workspace-picker";
import { WorkspaceChat } from "@/components/workspace-chat";
import { useChatTediPreference } from "@/lib/use-chat-model-preference";
import { usePickableTedis, useTediName } from "@/lib/use-tedi-names";
import { useWorkspaceChat } from "@/lib/use-workspace-chat";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { StartSideChat } from "./chat-reading-controls";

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
	draftOrigin,
	onChooseWorkspace,
	conversationId,
	onOpenList,
	onStartSideChat,
	onSelectConversation,
	onConversationCreated,
	onConversations,
}: {
	workspaceId: string;
	draftOrigin: string;
	defaultWorkspace: {
		id: string;
		name: string;
		ownerUserId: string | null;
	} | null;
	onChooseWorkspace: (workspaceId: string) => void;
	/** The workspace's own conversation id; null before the first message. */
	conversationId: string | null;
	onOpenList: () => void;
	onStartSideChat?: StartSideChat;
	onSelectConversation: (conversationId: string | null) => void;
	onConversationCreated: (conversationId: string) => void;
	onConversations: (conversations: readonly ConversationSummary[]) => void;
}) {
	const tedis = usePickableTedis(defaultWorkspace?.ownerUserId ?? undefined);
	const preference = useChatTediPreference();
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
	const savedRecipient = conversationId
		? conversations.find((row) => row.id === conversationId)?.tediId
		: preference.value;
	const tediId = picked ? picked.tediId : savedRecipient;
	const explicitRecipient = picked
		? picked.tediId
		: conversationId
			? undefined
			: preference.value;
	const loadingRecipient =
		!picked && (conversationId ? tediId === undefined : !preference.settled);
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
		useTediName(tediId ?? null) ??
		(tediId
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
			<WorkspaceChat
				workspaceId={workspaceId}
				conversationId={conversationId}
				listOpen={false}
				onOpenList={onOpenList}
				onStartSideChat={onStartSideChat}
				onSelectConversation={onSelectConversation}
				onConversationCreated={(id) => {
					if (picked) setSelection({ ...picked, conversationId: id });
					onConversationCreated(id);
				}}
				onConversations={reportConversations}
				autoFocusComposer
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
				newDraftScope={`chat:${draftOrigin}`}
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

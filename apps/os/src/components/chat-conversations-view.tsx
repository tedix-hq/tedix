import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ChatActiveHeader } from "@/components/chat-active-header";
import { ChatDirectoryPanel } from "@/components/chat-directory-panel";
import { ChatExecutionDetailsProvider } from "@/components/chat-execution-sheet";
import { ChatReadingLayout } from "@/components/chat-reading-controls";
import { SaveAsWorkspaceButton } from "@/components/chat-save-as-workspace-button";
import { ChatSideChat } from "@/components/chat-side-chat";
import { ChatTediThread } from "@/components/chat-tedi-thread";
import { ChatThread } from "@/components/chat-thread";
import { useChatWebMcpTools } from "@/components/chat-webmcp-tools";
import { LoadError } from "@/components/kumo/alert";
import { Page } from "@/components/kumo/page";
import { LoadingArea } from "@/components/loading-area";
import { useChatListRows } from "@/components/use-chat-list-rows";
import { useChatPersonalWorkspace } from "@/components/use-chat-personal-workspace";
import { useChatSideChat } from "@/components/use-chat-side-chat";
import type { ChatSearch } from "@/lib/canvas-search";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";

const ignoreConversations = () => {};

export function ChatConversations() {
	const navigate = useNavigate();
	const search: ChatSearch = useSearch({ from: "/_session/_tenant/chat" });
	const routeConversationId = search.conversation ?? null;
	const [selection, setSelection] = useState<{
		conversationId: string | null;
	} | null>(null);
	const activeConversationId = selection
		? selection.conversationId
		: routeConversationId;
	useChatWebMcpTools();
	const [mobileListOpen, setMobileListOpen] = useState(false);
	useEffect(() => {
		setSelection(null);
		setMobileListOpen(false);
	}, [routeConversationId]);
	const [desktopListOpen, setDesktopListOpen] = useState(true);
	const toggleList = () => {
		if (window.matchMedia("(min-width: 768px)").matches) {
			setDesktopListOpen((open) => !open);
		} else {
			setMobileListOpen((open) => !open);
		}
	};
	const [newConversationKey, setNewConversationKey] = useState(0);
	const [draftWorkspace, setDraftWorkspace] = useState<{
		id: string;
		origin: string;
		briefRecipient?: { tediId: string | null | undefined };
	} | null>(null);
	const tediChat = parseTediChatConversationId(activeConversationId);
	const showTediChat = activeConversationId === null || tediChat !== null;
	const { personal, personalWorkspace, ensurePersonal } =
		useChatPersonalWorkspace({
			needsFreshChat: activeConversationId === null && !search.workspace,
		});
	const { sideChat, sideOpen, setSideOpen, parentOfSideChat, startSideChat } =
		useChatSideChat({
			activeConversationId,
			personalWorkspace,
			ensurePersonal,
		});
	const tediWorkspaceId =
		tediChat?.workspaceId ??
		draftWorkspace?.id ??
		search.workspace ??
		personalWorkspace?.id ??
		null;
	const { listRows, setTediConversations } = useChatListRows(personalWorkspace);
	const conversationLookup = useQuery({
		...osQuery.kernelRuntime.listConversations.queryOptions({
			input: {
				conversationId: activeConversationId ?? "",
				includeArchived: true,
				limit: 1,
			},
		}),
		enabled: activeConversationId !== null && tediChat === null,
	});
	const activeConversation = conversationLookup.data?.conversations.find(
		(conversation) => conversation.id === activeConversationId,
	);

	const selectConversation = (
		conversationId: string | null,
		briefRecipient?: { tediId: string | null | undefined },
	) => {
		if (conversationId && conversationId === activeConversationId) {
			setMobileListOpen(false);
			return;
		}
		// Start fresh for New and for Home chat. Workspace chats in the same
		// workspace switch subscriptions on the mounted thread's socket.
		const nextChat = parseTediChatConversationId(conversationId);
		const workspace = nextChat?.workspaceId ?? tediWorkspaceId ?? undefined;
		if (!nextChat) setNewConversationKey((key) => key + 1);
		setDraftWorkspace(
			briefRecipient && workspace
				? { id: workspace, origin: workspace, briefRecipient }
				: null,
		);
		setSelection({ conversationId });
		setMobileListOpen(false);
		void navigate({
			to: "/chat",
			search: { conversation: conversationId ?? undefined, workspace },
			replace: true,
		});
	};

	return (
		<ChatExecutionDetailsProvider
			runId={search.details}
			branchId={search.branch}
			onOpen={(runId) => {
				void navigate({
					to: "/chat",
					search: {
						conversation: activeConversationId ?? undefined,
						workspace: tediWorkspaceId ?? undefined,
						details: runId,
					},
					resetScroll: false,
				});
			}}
			onClose={() => {
				void navigate({
					to: "/chat",
					search: {
						conversation: activeConversationId ?? undefined,
						workspace: tediWorkspaceId ?? undefined,
					},
					replace: true,
					resetScroll: false,
				});
			}}
		>
			<Page
				fullHeight
				width="bleed"
				// On a phone an open conversation runs edge to edge; the chat keeps
				// its own 16px inset.
				className={`flex min-h-0 flex-1 flex-col gap-0 md:flex-row md:gap-4 ${mobileListOpen ? "" : "max-md:p-0"}`}
			>
				<h1 className="sr-only">Chat</h1>
				<ChatDirectoryPanel
					mobileListOpen={mobileListOpen}
					desktopListOpen={desktopListOpen}
					onCloseMobileList={() => setMobileListOpen(false)}
					activeConversationId={activeConversationId}
					onSelect={selectConversation}
					listRows={listRows}
					personalWorkspace={personalWorkspace}
					showTediListFeed={
						!showTediChat || tediWorkspaceId !== personalWorkspace?.id
					}
					onTediConversations={setTediConversations}
				/>
				<section
					aria-label="Active conversation"
					data-slot="chat-active-conversation"
					className={`${mobileListOpen ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 flex-col md:flex`}
				>
					<ChatReadingLayout
						desktopSidebarOpen={desktopListOpen}
						onResumeSideChat={
							parentOfSideChat ? () => setSideOpen(true) : undefined
						}
					>
						<ChatActiveHeader
							showTediChat={showTediChat}
							tediWorkspaceId={tediWorkspaceId}
							activeConversationId={activeConversationId}
							onToggleList={toggleList}
							onDeleted={() => {
								selectConversation(null);
								setMobileListOpen(true);
							}}
						/>
						{showTediChat ? (
							tediWorkspaceId ? (
								<ChatTediThread
									key={`${newConversationKey}:${tediWorkspaceId}`}
									workspaceId={tediWorkspaceId}
									defaultWorkspace={personalWorkspace}
									draftOrigin={draftWorkspace?.origin ?? tediWorkspaceId}
									briefRecipient={
										activeConversationId === null
											? draftWorkspace?.briefRecipient
											: undefined
									}
									onChooseWorkspace={(id) => {
										setDraftWorkspace({
											id,
											origin: draftWorkspace?.origin ?? tediWorkspaceId,
										});
										void navigate({
											to: "/chat",
											search: { workspace: id },
											replace: true,
										});
									}}
									conversationId={tediChat?.conversationId ?? null}
									onOpenList={toggleList}
									onStartSideChat={startSideChat}
									onFreshChat={(tediId) => selectConversation(null, { tediId })}
									onSelectConversation={(conversationId) => {
										selectConversation(
											conversationId
												? tediChatConversationId(
														tediWorkspaceId,
														conversationId,
													)
												: null,
										);
									}}
									onConversationCreated={(conversationId) => {
										const id = tediChatConversationId(
											tediWorkspaceId,
											conversationId,
										);
										setSelection({ conversationId: id });
										setDraftWorkspace(null);
										void navigate({
											to: "/chat",
											search: { conversation: id, workspace: tediWorkspaceId },
											replace: true,
										});
									}}
									onConversations={
										tediWorkspaceId === personalWorkspace?.id
											? setTediConversations
											: ignoreConversations
									}
								/>
							) : personal.isError || ensurePersonal.isError ? (
								<LoadError
									title="This chat couldn't be opened"
									error={personal.error ?? ensurePersonal.error}
									help="The private workspace your new chats run in is not available."
									onRetry={() => {
										ensurePersonal.reset();
										void personal.refetch();
									}}
								/>
							) : (
								<LoadingArea className="flex-1" label="Opening the chat" />
							)
						) : activeConversationId && conversationLookup.isPending ? (
							<LoadingArea className="flex-1" label="Loading conversation" />
						) : activeConversationId &&
						  (conversationLookup.isError || !activeConversation) ? (
							<LoadError
								title="This conversation couldn't be loaded"
								error={conversationLookup.error}
								help={
									conversationLookup.isError
										? undefined
										: "It may have been removed, or you may no longer have access."
								}
								onRetry={() => conversationLookup.refetch()}
								retrying={conversationLookup.isFetching}
							/>
						) : (
							<ChatThread
								key={newConversationKey}
								detailsActions={
									activeConversationId ? (
										<SaveAsWorkspaceButton
											conversationId={activeConversationId}
										/>
									) : null
								}
								conversationId={activeConversationId}
								onStartSideChat={startSideChat}
								workspaceId={activeConversation?.workspaceId ?? undefined}
							/>
						)}
					</ChatReadingLayout>
					{sideChat ? (
						<ChatSideChat
							key={sideChat.id}
							session={sideChat}
							open={parentOfSideChat && sideOpen}
							onOpenChange={setSideOpen}
							onReturn={(text) =>
								parentOfSideChat &&
								sideChat.appendToParent(`Side chat conclusion:\n${text}`)
							}
						/>
					) : null}
				</section>
			</Page>
		</ChatExecutionDetailsProvider>
	);
}

import { ChatExecutionDetailsProvider } from "@/components/chat-execution-sheet";
import { ArrowLeft, FolderPlus } from "@phosphor-icons/react";
import { AGENT_BROWSER_CHAT_ENTRY } from "@tedix/api-contract/schemas/agent-browser-chat";
import { CHAT_IMPORT_ENTRY } from "@tedix/api-contract/schemas/chat-import";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useContext, useEffect, useMemo, useState } from "react";
import { ChatConversationHeader } from "@/components/chat-conversation-header";
import {
	ChatSideChat,
	type SideChatSession,
} from "@/components/chat-side-chat";
import { writeWorkspaceChatDraft } from "@/lib/workspace-chat-draft";
import { toast } from "@/components/kumo/toast";
import {
	ChatReadingLayout,
	ChatSidebarToggle,
	type StartSideChat,
} from "@/components/chat-reading-controls";
import {
	conversationListQueryOptions,
	conversationTitle,
} from "@/components/chat-conversations";
import {
	CHAT_CONVERSATIONS_QUERY_KEY,
	ChatSidebar,
} from "@/components/chat-sidebar";
import {
	ChatTediListFeed,
	ChatTediThread,
} from "@/components/chat-tedi-thread";
import { ChatThread } from "@/components/chat-thread";
import {
	parseTediChatConversationId,
	recentWorkspaceChatRows,
	tediChatConversationId,
	tediChatListRows,
} from "@/lib/chat-tedi-conversations";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { useTediProfiles } from "@/lib/use-tedi-names";
import { useChatWebMcpTools } from "@/components/chat-webmcp-tools";
import { Button } from "@/components/kumo/button";
import { KumoTabs } from "@/components/kumo/tabs";
import { LoadError } from "@/components/kumo/alert";
import { Page } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { ChatSearch } from "@/lib/canvas-search";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { LoadingArea } from "@/components/loading-area";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import {
	AGENTS_ENTRY,
	AgentsConfigSchema,
} from "@tedix/api-contract/schemas/os-session-apps";
import { thisComputer } from "@/lib/this-computer";
import { useWorkApps } from "@/lib/use-work-apps";
import { OsIdentityContext } from "@/lib/os-identity-context";

/** Workspace names are capped at 120 characters by the contract. */
const WORKSPACE_NAME_MAX_CHARS = 120;

/**
 * "Save as workspace" for a chat that has none: the conversation and the
 * outputs it made move into a new workspace, which then opens with it.
 */
function SaveAsWorkspaceButton({ conversationId }: { conversationId: string }) {
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const conversations = useInfiniteQuery(
		conversationListQueryOptions(undefined, false),
	);
	const conversation =
		conversations.data?.pages
			.flatMap((page) => page.conversations ?? [])
			.find((candidate: HomeConversation) => candidate.id === conversationId) ??
		null;
	const save = useMutation({
		mutationFn: (input: { conversationId: string; name: string }) =>
			osApi.osWorkspaces.workspaces.createFromConversation(input),
		onSuccess: ({ workspace }) => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspaces(),
			});
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			void queryClient.invalidateQueries({
				queryKey: CHAT_CONVERSATIONS_QUERY_KEY,
			});
			void navigate({
				to: "/workspace/$workspaceId",
				params: { workspaceId: workspace.id },
				search: { conversation: conversationId },
			});
		},
	});
	// Only a chat the list knows to have no workspace can be saved as one.
	if (!conversation || conversation.workspaceId) return null;
	return (
		<div className="flex min-w-0 shrink-0 items-center justify-end gap-2">
			{save.isError ? (
				<Text as="span" role="caption" tone="error">
					{errorMessage(save.error, "The workspace could not be created.")}
				</Text>
			) : null}
			<Button
				loading={save.isPending}
				disabled={save.isPending}
				onClick={() =>
					save.mutate({
						conversationId,
						name: conversationTitle(conversation).slice(
							0,
							WORKSPACE_NAME_MAX_CHARS,
						),
					})
				}
				size="sm"
				variant="ghost"
			>
				<FolderPlus size={14} />
				Save as workspace
			</Button>
		</div>
	);
}

const ignoreConversations = () => {};

/**
 * The Chat surface.
 *
 * Selection is the URL — `/chat?conversation=<id>` — so a thread is a
 * shareable, reloadable link (the embedded widget deep-links here) and
 * picking one from the list is a `replace`, never a history entry per click.
 * No param is the synthetic fresh-thread state: landing on `/chat` lands on a
 * new conversation, not on whichever thread happened to be most recent.
 *
 * A new chat runs in the selected workspace (the person's private workspace
 * by default), and its id is `ws:{workspaceId}:{conversationId}`. Older
 * Home conversations (any other id) stay on the Home path, readable and
 * continuable there.
 */
export function ChatPage() {
	const identity = useContext(OsIdentityContext);
	if (identity?.agentSession)
		return (
			<WorkspaceAppRenderer
				manifest={{ entry: AGENT_BROWSER_CHAT_ENTRY, capabilities: [] }}
			/>
		);
	return thisComputer() === "desktop-app" ? (
		<DesktopChat />
	) : (
		<ChatConversations />
	);
}

function DesktopChat() {
	const { apps } = useWorkApps(false);
	const [showSessions, setShowSessions] = useState(false);
	const sessions = apps.find(
		(app) =>
			app.manifest.entry === AGENTS_ENTRY &&
			AgentsConfigSchema.safeParse(app.manifest.config).success,
	);
	const sessionsOpen = Boolean(showSessions && sessions);
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{sessions ? (
				<div className="shrink-0 px-3">
					<KumoTabs
						aria-label="Chat views"
						variant="underline"
						value={sessionsOpen ? "sessions" : "conversations"}
						onValueChange={(value) => setShowSessions(value === "sessions")}
						tabs={[
							{ value: "conversations", label: "Conversations" },
							{ value: "sessions", label: "Sessions" },
						]}
					/>
				</div>
			) : null}
			<div className={sessionsOpen ? "hidden" : "flex min-h-0 flex-1"}>
				<ChatConversations />
			</div>
			{sessionsOpen && sessions ? (
				<div className="flex min-h-0 flex-1 flex-col">
					<WorkspaceAppRenderer
						key={sessions.gadget.id}
						manifest={sessions.manifest}
						workspaceId={sessions.gadget.workspaceId}
						sessionControls
					/>
				</div>
			) : null}
		</div>
	);
}

function ChatConversations() {
	const queryClient = useQueryClient();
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
	const [sideChat, setSideChat] = useState<SideChatSession | null>(null);
	const [sideOpen, setSideOpen] = useState(false);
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
	const personalInput = { input: { create: false, defaultChats: true } };
	const personal = useQuery({
		...osQuery.osWorkspaces.workspaces.personal.queryOptions(personalInput),
		staleTime: Number.POSITIVE_INFINITY,
	});
	const personalWorkspace = personal.data?.workspace ?? null;
	const ensurePersonal = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.workspaces.personal({
				create: true,
				defaultChats: true,
			}),
		onSuccess: (data) => {
			queryClient.setQueryData(
				osQuery.osWorkspaces.workspaces.personal.queryKey(personalInput),
				data,
			);
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspaces(),
			});
		},
	});
	const needsPersonal =
		activeConversationId === null &&
		!search.workspace &&
		personal.isSuccess &&
		!personalWorkspace;
	const ensure = ensurePersonal.mutate;
	const ensureIdle = ensurePersonal.isIdle;
	const parentOfSideChat =
		sideChat !== null && sideChat.parentId === activeConversationId;
	useEffect(() => {
		if (sideChat && !parentOfSideChat) {
			setSideChat(null);
			setSideOpen(false);
		}
	}, [parentOfSideChat, sideChat]);
	const startSideChat: StartSideChat | undefined =
		activeConversationId && !ensurePersonal.isPending
			? (text, appendToParent) => {
					const trigger =
						document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
					void (async () => {
						try {
							const workspace =
								personalWorkspace ??
								(await ensurePersonal.mutateAsync()).workspace;
							if (
								!workspace ||
								workspace.visibility !== "private" ||
								!workspace.ownerUserId
							)
								throw new Error("A private Chats workspace is required.");
							const id = `side:${crypto.randomUUID()}`;
							writeWorkspaceChatDraft(
								id,
								null,
								`Discuss this message from my parent chat:\n\n${text}`,
							);
							setSideChat({
								id,
								parentId: activeConversationId,
								workspaceId: workspace.id,
								appendToParent,
								trigger,
							});
							setSideOpen(true);
						} catch (error) {
							toast.error(
								errorMessage(error, "Could not open your private side chat."),
							);
						}
					})();
				}
			: undefined;
	useEffect(() => {
		if (needsPersonal && ensureIdle) ensure();
	}, [needsPersonal, ensureIdle, ensure]);
	const tediWorkspaceId =
		tediChat?.workspaceId ??
		draftWorkspace?.id ??
		search.workspace ??
		personalWorkspace?.id ??
		null;
	const [tediConversations, setTediConversations] = useState<
		readonly ConversationSummary[]
	>([]);
	const tediProfiles = useTediProfiles();
	const tediRows = useMemo(
		() =>
			personalWorkspace
				? tediChatListRows(
						personalWorkspace.id,
						personalWorkspace.organizationId,
						tediConversations,
						tediProfiles,
					)
				: [],
		[personalWorkspace, tediConversations, tediProfiles],
	);
	// Chats the person took part in inside their other workspaces.
	const recentWorkspaceChats = useQuery({
		...osQuery.workspaceUnread.recentChats.queryOptions({ input: {} }),
		refetchInterval: 30_000,
	});
	const listRows = useMemo(
		() => [
			...tediRows,
			...recentWorkspaceChatRows(
				recentWorkspaceChats.data?.chats ?? [],
				personalWorkspace?.organizationId ?? "",
				personalWorkspace?.id,
				tediProfiles,
			),
		],
		[tediRows, recentWorkspaceChats.data, personalWorkspace, tediProfiles],
	);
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
				<aside
					id="chat-conversation-directory"
					data-slot="chat-conversation-directory"
					data-focus-ring="inset"
					className={`${mobileListOpen ? "block" : "hidden"} ${desktopListOpen ? "md:block" : "md:hidden"} min-h-0 flex-1 overflow-y-auto md:max-h-none md:w-72 md:flex-none md:border-r md:border-kumo-line md:pr-3`}
				>
					<Button
						aria-label="Return to conversation"
						className="md:hidden"
						onClick={() => setMobileListOpen(false)}
						size="icon-sm"
						variant="ghost"
					>
						<ArrowLeft aria-hidden />
					</Button>
					<ChatSidebar
						activeConversationId={activeConversationId}
						onSelect={selectConversation}
						extraConversations={listRows}
						personalWorkspace={personalWorkspace ?? undefined}
						importAction={
							personalWorkspace ? (
								<WorkspaceAppRenderer
									manifest={{
										entry: CHAT_IMPORT_ENTRY,
										capabilities: [],
										config: {
											organizationId: personalWorkspace.organizationId,
										},
									}}
								/>
							) : null
						}
					/>
					{personalWorkspace &&
					(!showTediChat || tediWorkspaceId !== personalWorkspace.id) ? (
						<ChatTediListFeed
							workspaceId={personalWorkspace.id}
							onConversations={setTediConversations}
						/>
					) : null}
				</aside>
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
						{showTediChat ? (
							// The chat brings its own way back once it opens; until then,
							// a phone still needs one to reach the list.
							tediWorkspaceId ? null : (
								<div className="chat-compact-header">
									<ChatSidebarToggle onClick={toggleList} />
								</div>
							)
						) : (
							<div className="chat-compact-header">
								<ChatConversationHeader
									key={activeConversationId}
									conversationId={activeConversationId}
									onBack={toggleList}
									onDeleted={() => {
										selectConversation(null);
										setMobileListOpen(true);
									}}
								/>
							</div>
						)}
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

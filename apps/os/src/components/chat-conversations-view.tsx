import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import {
	lazy,
	Suspense,
	useContext,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { ChatActiveHeader } from "@/components/chat-active-header";
import { ChatDirectoryPanel } from "@/components/chat-directory-panel";
import { ChatExecutionDetailsProvider } from "@/components/chat-execution-sheet";
import { ChatReadingLayout } from "@/components/chat-reading-layout";
import { useChatPanelConnections } from "@/components/chat-panel-connections";
import { SaveAsWorkspaceButton } from "@/components/chat-save-as-workspace-button";
import { ChatTediThread } from "@/components/chat-tedi-thread";
import {
	ChatCorrectionDraft,
	ReceivedChatCorrection,
} from "@/components/workspace-chat-correction";
import { LoadError } from "@/components/kumo/alert";
import { Page } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { useChatListRows } from "@/components/use-chat-list-rows";
import { useChatPersonalWorkspace } from "@/components/use-chat-personal-workspace";
import { useChatSideChat } from "@/components/use-chat-side-chat";
import { DETAILS_DESKTOP } from "@/components/chat-reading-context";
import { isPoppedOutWindow } from "@/lib/desktop-pop-out";
import { useMediaQuery } from "@/lib/use-media-query";
import { useChatWebMcpTools } from "@/components/use-chat-webmcp";
import { WORKSPACE_AGENT } from "@/components/composer-recipients";
import { toast } from "@/components/kumo/toast";
import {
	carriedAnswerDraftScope,
	carriedAnswerRecipient,
	type CarriedAnswer,
	saveCarriedAnswerDraft,
} from "@/lib/carried-answer";
import { readHandoffDraft } from "@/lib/chat-handoff";
import { errorMessage } from "@/lib/orpc-error";
import type { ChatSearch } from "@/lib/canvas-search";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";
import { osQuery } from "@/lib/os-query-options";
import { ConversationsEmpty } from "@/components/conversations-empty";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsLocale } from "@/lib/use-os-locale";
import { germanCopy } from "@/shared/os-copy-de";

// A side chat and a chat from the older Home open less often than a chat.
const ChatSideChat = lazy(async () => ({
	default: (await import("@/components/chat-side-chat")).ChatSideChat,
}));
const SideChatBody = lazy(async () => ({
	default: (await import("@/components/chat-side-chat")).SideChatBody,
}));
const ChatThread = lazy(async () => ({
	default: (await import("@/components/chat-thread")).ChatThread,
}));

const ignoreConversations = () => {};

export function ChatConversations() {
	useOsLocale();
	const navigate = useNavigate();
	const search: ChatSearch = useSearch({ from: "/_session/_tenant/chat" });
	const correctionDraft = useQuery({
		...osQuery.osWorkspaces.conversations.readCorrectionDraft.queryOptions({
			input: { id: search.correctionDraft ?? "" },
		}),
		enabled: !!search.correctionDraft,
		retry: false,
		gcTime: 0,
	});
	const preparedCorrection = useMemo(() => {
		if (
			correctionDraft.isError ||
			!correctionDraft.data ||
			!search.correctionDraft
		)
			return null;
		return { ...correctionDraft.data, id: search.correctionDraft };
	}, [correctionDraft.isError, correctionDraft.data, search.correctionDraft]);
	const profileDraftKey = useLocation({
		select: (location) => (search.tedi ? location.state.__TSR_key : undefined),
	});
	const activeConversationId = search.conversation ?? null;
	const identity = useContext(OsIdentityContext);
	const access = useOsOperationalContext();
	const permissions = access.data?.authority.permissions;
	const readOnly = Boolean(
		permissions?.includes("os:read") && !permissions.includes("os:author"),
	);
	const [temporaryAccount] = useState(() => crypto.randomUUID());
	useChatWebMcpTools();
	// The phone's list, or the chat it closes on leaving. Closing it any sooner
	// would lay that chat out again only to replace it.
	const [mobileList, setMobileListOpen] = useState<
		boolean | { leaving: string | null }
	>(false);
	const mobileListOpen =
		typeof mobileList === "boolean"
			? mobileList
			: mobileList.leaving === activeConversationId;
	if (!mobileListOpen && mobileList) setMobileListOpen(false);
	const [desktopListOpen, setDesktopListOpen] = useState(true);
	const [keepDirectoryFocus, setKeepDirectoryFocus] = useState(false);
	const activePanel = useRef<HTMLElement>(null);
	const focusConversation = () => {
		requestAnimationFrame(() => activePanel.current?.focus());
	};
	const closeMobileList = () => {
		setMobileListOpen(false);
		requestAnimationFrame(() =>
			document
				.querySelector<HTMLButtonElement>(
					'[aria-controls="chat-conversation-directory"]',
				)
				?.focus(),
		);
	};
	const toggleList = () => {
		if (window.matchMedia("(min-width: 768px)").matches) {
			setDesktopListOpen((open) => !open);
		} else {
			setMobileListOpen(true);
		}
	};
	// A wide screen keeps its list beside the chat, so only a phone has to open it.
	const showPhoneList = () => {
		// A chat's own window has nothing left to show without its chat.
		if (isPoppedOutWindow()) return window.close();
		if (!window.matchMedia("(min-width: 768px)").matches)
			setMobileListOpen(true);
	};
	const [newConversationKey, setNewConversationKey] = useState(0);
	const [briefDraft, setBriefDraft] = useState<{
		workspaceId: string;
		recipient: { tediId: string | null | undefined };
	} | null>(null);
	const tediChat = parseTediChatConversationId(activeConversationId);
	const showTediChat = activeConversationId === null || tediChat !== null;
	const { personal, personalWorkspace, ensurePersonal, openPrivateWorkspace } =
		useChatPersonalWorkspace({
			needsFreshChat:
				!access.isPending &&
				!readOnly &&
				activeConversationId === null &&
				!search.correction &&
				!search.workspace,
		});
	const {
		listRows,
		pending,
		setTediConversations,
		older,
		setIncludeArchived,
		tediConversations,
	} = useChatListRows(personalWorkspace);
	const {
		sideChat,
		tabs,
		sessions,
		show,
		close,
		created,
		request,
		sideOpen,
		setSideOpen,
		startSideChat,
	} = useChatSideChat({
		activeConversationId,
		openPrivateWorkspace,
		workspaceId: personalWorkspace?.id,
		conversations: tediConversations ?? [],
	});
	const wideChat = useMediaQuery(DETAILS_DESKTOP);
	const tediWorkspaceId =
		tediChat?.workspaceId ?? search.workspace ?? personalWorkspace?.id ?? null;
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

	const topicId = activeConversation?.workspaceId ?? tediWorkspaceId;
	const panelConnections = useChatPanelConnections(
		activeConversationId && !tediChat
			? (activeConversation?.workspaceId ?? null)
			: topicId,
		wideChat && activeConversationId !== null && !identity?.agentSession,
	);
	const account =
		identity?.subject || personalWorkspace?.ownerUserId || temporaryAccount;
	const draftScope = `chat:${JSON.stringify([account, tediWorkspaceId])}`;
	const carriedFrom =
		activeConversationId === null && search.answer ? search.from : undefined;
	const carried =
		carriedFrom &&
		search.answer &&
		personalWorkspace?.visibility === "private" &&
		tediWorkspaceId === personalWorkspace.id
			? {
					draftScope: carriedAnswerDraftScope(
						account,
						personalWorkspace.id,
						carriedFrom,
						search.answer,
					),
					onBack: () => selectConversation(carriedFrom),
				}
			: undefined;
	const currentDraft = useRef<string | null>(null);
	const draftInstance = JSON.stringify([
		account,
		tediWorkspaceId,
		newConversationKey,
	]);
	useLayoutEffect(() => {
		currentDraft.current = activeConversationId === null ? draftInstance : null;
		return () => {
			currentDraft.current = null;
		};
	}, [activeConversationId, draftInstance]);

	const selectTopic = (workspaceId: string, fromDirectory: boolean) => {
		if (workspaceId === topicId) return;
		currentDraft.current = null;
		setBriefDraft(null);
		setKeepDirectoryFocus(fromDirectory);
		void navigate({
			to: "/chat",
			search: {
				workspace: workspaceId,
				draftSkill: search.draftSkill,
				prompt: search.prompt,
				handoff: search.handoff,
			},
			replace: true,
			resetScroll: false,
		}).then(() => {
			if (!fromDirectory) return;
			requestAnimationFrame(() =>
				document
					.querySelector<HTMLButtonElement>(
						'#chat-conversation-directory [data-chat-topic][aria-pressed="true"]',
					)
					?.focus({ preventScroll: true }),
			);
		});
	};

	const selectConversation = (
		conversationId: string | null,
		briefRecipient?: { tediId: string | null | undefined },
	) => {
		const stays = conversationId === activeConversationId;
		if (stays) setMobileListOpen(false);
		else if (mobileListOpen)
			setMobileListOpen({ leaving: activeConversationId });
		setKeepDirectoryFocus(false);
		if (conversationId && stays) {
			focusConversation();
			return;
		}
		currentDraft.current = null;
		const nextChat = parseTediChatConversationId(conversationId);
		const workspace = nextChat?.workspaceId ?? topicId ?? undefined;
		if (!nextChat) setNewConversationKey((key) => key + 1);
		setBriefDraft(
			briefRecipient && workspace
				? { workspaceId: workspace, recipient: briefRecipient }
				: null,
		);
		void navigate({
			to: "/chat",
			search: { conversation: conversationId ?? undefined, workspace },
			replace: true,
		}).then(focusConversation);
	};

	const carryAnswer =
		activeConversationId && openPrivateWorkspace
			? (answer: CarriedAnswer) => {
					void (async () => {
						try {
							const workspace = await openPrivateWorkspace();
							const saved = saveCarriedAnswerDraft(
								carriedAnswerDraftScope(
									identity?.subject || workspace.ownerUserId,
									workspace.id,
									activeConversationId,
									answer.id,
								),
								activeConversationId,
								answer.text,
							);
							if (!saved)
								throw new Error("This browser couldn't keep the draft.");
							currentDraft.current = null;
							setKeepDirectoryFocus(false);
							setBriefDraft(null);
							setNewConversationKey((key) => key + 1);
							// A history entry of its own, so Back returns to the source.
							await navigate({
								to: "/chat",
								search: {
									workspace: workspace.id,
									from: activeConversationId,
									answer: answer.id,
									recipient:
										answer.tediId === null ? WORKSPACE_AGENT : answer.tediId,
								},
							});
						} catch (error) {
							toast.error(
								errorMessage(
									error,
									"Could not quote this answer in a new chat.",
								),
							);
						}
					})();
				}
			: undefined;

	const page = (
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
				className={`flex min-h-0 flex-1 flex-col gap-0 md:flex-row md:gap-0 md:p-0! ${mobileListOpen ? "" : "max-md:p-0"}`}
			>
				<h1 className="sr-only">Chat</h1>
				<ChatDirectoryPanel
					readOnly={readOnly}
					mobileListOpen={mobileListOpen}
					desktopListOpen={desktopListOpen && !isPoppedOutWindow()}
					onCloseMobileList={closeMobileList}
					topicId={topicId}
					onSelectTopic={(id) => selectTopic(id, true)}
					activeConversationId={activeConversationId}
					onSelect={selectConversation}
					listRows={listRows}
					older={older}
					onShowArchived={setIncludeArchived}
					listPending={personal.isPending || pending}
					personalWorkspace={personalWorkspace}
					showTediListFeed={
						!showTediChat || tediWorkspaceId !== personalWorkspace?.id
					}
					onTediConversations={setTediConversations}
				/>
				<section
					aria-label={germanCopy("Active chat", "Aktiver Chat")}
					ref={activePanel}
					tabIndex={-1}
					data-slot="chat-active-conversation"
					data-list-open={mobileListOpen || undefined}
					className={`${mobileListOpen ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 flex-col md:flex`}
				>
					{search.correction ? (
						<ReceivedChatCorrection
							id={search.correction}
							onClose={() =>
								void navigate({
									to: "/chat",
									search: { ...search, correction: undefined },
									replace: true,
								})
							}
						/>
					) : null}
					{correctionDraft.isError ? (
						<Text className="p-2" role="body">
							This correction draft is unavailable.
						</Text>
					) : null}
					<ChatReadingLayout
						chatKey={activeConversationId}
						panelConnections={panelConnections}
						desktopSidebarOpen={desktopListOpen}
						cloudBrowser={tediChat}
						onResumeSideChat={
							sessions.length
								? () => show((sideChat ?? sessions[0]!).id)
								: undefined
						}
						sideChats={{
							items: sessions.map((item) => ({
								id: item.id,
								title: item.title,
								running:
									tediConversations?.find(
										(row) => row.id === item.conversationId,
									)?.running ?? false,
							})),
							show,
							onNew: startSideChat
								? () => void startSideChat.start("")
								: undefined,
						}}
						onNewSideChat={
							startSideChat ? () => void startSideChat.start("") : undefined
						}
						sideChat={
							wideChat && sessions.length
								? {
										tabs,
										closed: sessions.filter((item) => !tabs.includes(item)),
										show,
										close,
										active: sideChat?.id,
										body: sideChat ? (
											<Suspense fallback={<LoadingArea className="flex-1" />}>
												<SideChatBody
													key={sideChat.id}
													session={sideChat}
													onCreated={created}
													onOpenChange={setSideOpen}
												/>
											</Suspense>
										) : null,
										request,
									}
								: null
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
							readOnly && !activeConversationId && !search.workspace ? (
								<ConversationsEmpty
									title={germanCopy(
										"You have read-only access",
										"Du hast nur Lesezugriff",
									)}
									description={germanCopy(
										"You can read chats shared with you. To start a chat, ask an owner or admin for Member access.",
										"Du kannst freigegebene Chats lesen. Um einen Chat zu starten, bitte die Organisationsleitung oder einen Admin um Mitgliedszugriff.",
									)}
								/>
							) : tediWorkspaceId && !(carriedFrom && personal.isPending) ? (
								<ChatTediThread
									key={draftInstance}
									workspaceId={tediWorkspaceId}
									defaultWorkspace={personalWorkspace}
									draftScope={
										search.tedi
											? `${draftScope}:profile:${search.tedi}:${profileDraftKey ?? temporaryAccount}`
											: draftScope
									}
									carried={carried}
									draftSkill={search.draftSkill}
									prompt={
										search.handoff
											? readHandoffDraft(search.handoff)
											: search.prompt
									}
									briefRecipient={
										search.tedi
											? { tediId: search.tedi, fromProfile: true }
											: carried
												? carriedAnswerRecipient(search.recipient)
												: activeConversationId === null &&
													  briefDraft?.workspaceId === tediWorkspaceId
													? briefDraft.recipient
													: undefined
									}
									onChooseWorkspace={(id) => selectTopic(id, false)}
									autoFocusComposer={!keepDirectoryFocus && !mobileListOpen}
									visible={!mobileListOpen}
									conversationId={tediChat?.conversationId ?? null}
									searchMessageId={search.message}
									onOpenList={toggleList}
									onLeftDeletedChat={showPhoneList}
									onStartSideChat={startSideChat}
									onCarryAnswer={carryAnswer}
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
									onDirectReadCreated={(id) => {
										if (currentDraft.current === draftInstance)
											selectConversation(
												tediChatConversationId(tediWorkspaceId, id),
											);
									}}
									onConversationCreated={(conversationId) => {
										if (currentDraft.current !== draftInstance) return;
										const id = tediChatConversationId(
											tediWorkspaceId,
											conversationId,
										);
										currentDraft.current = null;
										setBriefDraft(null);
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
									title={germanCopy(
										"This chat couldn't be opened",
										"Dieser Chat konnte nicht geöffnet werden",
									)}
									error={personal.error ?? ensurePersonal.error}
									help={germanCopy(
										"The private workspace your new chats run in is not available.",
										"Dein privater Arbeitsbereich für neue Chats ist nicht verfügbar.",
									)}
									onRetry={() => {
										ensurePersonal.reset();
										void personal.refetch();
									}}
								/>
							) : (
								<LoadingArea
									className="flex-1"
									label={germanCopy("Opening the chat", "Chat wird geöffnet")}
								/>
							)
						) : activeConversationId && conversationLookup.isPending ? (
							<LoadingArea
								className="flex-1"
								label={germanCopy("Loading chat", "Chat wird geladen")}
							/>
						) : activeConversationId &&
						  (conversationLookup.isError || !activeConversation) ? (
							<LoadError
								title={germanCopy(
									"This chat couldn't be loaded",
									"Dieser Chat konnte nicht geladen werden",
								)}
								error={conversationLookup.error}
								help={
									conversationLookup.isError
										? undefined
										: germanCopy(
												"It may have been removed, or you may no longer have access.",
												"Möglicherweise wurde er entfernt oder du hast keinen Zugriff mehr.",
											)
								}
								onRetry={() => conversationLookup.refetch()}
								retrying={conversationLookup.isFetching}
							/>
						) : (
							<Suspense
								fallback={
									<LoadingArea
										className="flex-1"
										label={germanCopy("Loading chat", "Chat wird geladen")}
									/>
								}
							>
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
									searchMessageId={search.message}
									onStartSideChat={startSideChat}
									onCarryAnswer={carryAnswer}
									workspaceId={activeConversation?.workspaceId ?? undefined}
								/>
							</Suspense>
						)}
					</ChatReadingLayout>
					{sideChat && !wideChat ? (
						<Suspense fallback={null}>
							<ChatSideChat
								key={sideChat.id}
								session={sideChat}
								sessions={sessions}
								show={show}
								onCreated={created}
								open={sideOpen}
								onOpenChange={setSideOpen}
							/>
						</Suspense>
					) : null}
				</section>
			</Page>
		</ChatExecutionDetailsProvider>
	);
	return (
		<ChatCorrectionDraft.Provider value={preparedCorrection}>
			{page}
		</ChatCorrectionDraft.Provider>
	);
}

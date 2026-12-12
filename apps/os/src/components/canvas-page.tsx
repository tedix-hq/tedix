import "./canvas-page.css";
import "./output-views.css";
import { AppRuntimeDraftProvider } from "@/components/app-runtime-draft-store";
import { KeepAliveProvider } from "@/components/keep-alive";
import { useOsWorkspaceDirectory } from "@/components/os-organization-identity";
import { ListChecks, Plugs } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { getOsSurface } from "@/lib/os-navigation";
import {
	type CSSProperties,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { CanvasStagePending } from "@/routes/-pending";
import { useOutputArchiveAction } from "@/components/output-file-actions";
import { WorkspaceShareDialog } from "@/components/workspace-share-dialog";
import type { CaughtUpChat } from "@/components/workspace-chat";
import type { WorkspaceMenuItem } from "@/components/workspace-item-menu";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Page, PageHeader } from "@/components/kumo/page";
import { Progress } from "@/components/kumo/progress";
import {
	CanvasPaneSwitcher,
	canvasPhoneTab,
} from "@/components/canvas-pane-switcher";
import {
	persistWorkspaceOutputsPanelExpanded,
	restoreWorkspaceOutputsPanelExpanded,
	WORKSPACE_OUTPUTS_PANEL_ID,
	WorkspaceOutputsPanel,
	workspaceOutputsPanelItems,
} from "@/components/workspace-outputs-panel";
import {
	canvasDocFromSearch,
	canvasDocsFromSearch,
	canvasDocKey,
	type CanvasDocSelection,
	type CanvasWorkpieceSelection,
	type CanvasMobilePane,
	type CanvasSearch,
	type CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import { useWorkspacePresence } from "@/lib/workspace-presence";
import { hostWorkspaceChatDrafts } from "@/lib/workspace-chat-draft-handoff";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { WorkspaceChatFocusProvider } from "@/lib/workspace-chat-focus";
import {
	setChatNotifications,
	useWorkspaceUnread,
} from "@/lib/workspace-unread";
import { usePushConversation } from "@/lib/use-push-conversation";
import { UnreadFilesContext } from "@/components/unread-badge";
import { OS_COPY } from "@/shared/os-copy";
import {
	CANVAS_PANEL_WIDTH_KEY,
	CANVAS_PANEL_WIDTH_MIN,
	CANVAS_PANEL_WIDTH_MAX,
	CANVAS_PANEL_WIDTH_DEFAULT,
	CANVAS_CHAT_MIN_WIDTH,
	CANVAS_FILES_WIDTH_KEY,
	CANVAS_FILES_WIDTH_MIN,
	CANVAS_FILES_WIDTH_MAX,
	CANVAS_FILES_WIDTH_DEFAULT,
	CANVAS_CHAT_AND_DIVIDER_WIDTH,
	subscribeCanvasWidth,
	clampCanvasPanelWidth,
	isCanvasSimpleMode,
	restoreCanvasChatCollapsed,
	persistCanvasChatCollapsed,
	restoreCanvasStageClosed,
	persistCanvasStageClosed,
	CANVAS_PHONE_QUERY,
	useCanvasMediaQuery,
	useCanvasNarrow,
	useCanvasPanelResize,
	canvasColumnView,
} from "./canvas-layout-state";
import {
	hasOpenOverlay,
	shouldIgnoreEscapeShortcut,
	focusWorkspaceFocusModeControl,
} from "./canvas-focus";
import { WorkspaceConnectionsBody } from "./canvas-connections";
import { CanvasHeader } from "./canvas-header";
import { CanvasChatColumn } from "./canvas-chat-column";
import { CanvasStagePane } from "./canvas-stage-pane";
import { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import { useCanvasDocReconciliation } from "./use-canvas-doc-reconciliation";
import { createCanvasDocActions } from "./canvas-doc-actions";
import { useCanvasTabActions } from "./use-canvas-tab-actions";
import { useCanvasWorkpieceEditor } from "./use-canvas-workpiece-editor";

const OsCommandPalette = lazy(async () => ({
	default: (await import("@/components/os-command-palette")).OsCommandPalette,
}));

export function CanvasPage({
	workspaceId: requestedWorkspaceId,
}: {
	workspaceId: string;
}) {
	const surface = getOsSurface("workspaces");
	const { current: organizationWorkspace } = useOsWorkspaceDirectory();
	const queryClient = useQueryClient();
	const navigate = useNavigate({ from: "/workspace/$workspaceId" });
	const canvasSearch: CanvasSearch = useSearch({
		from: "/_session/_chrome-free/workspace_/$workspaceId",
	});
	const {
		conversation: requestedConversation,
		workpiece: requestedWorkpiece,
		view: requestedView,
		pane: requestedPane,
		focus: requestedFocus,
	} = canvasSearch;
	const requestedDoc = useMemo(
		() => canvasDocFromSearch(requestedWorkpiece),
		[requestedWorkpiece],
	);
	const requestedDocs = useMemo(
		() => canvasDocsFromSearch(canvasSearch.workpieces),
		[canvasSearch.workpieces],
	);
	const [selectedDoc, setSelectedDoc] =
		useState<CanvasWorkpieceSelection | null>(null);
	const [newEditorId, setNewEditorId] = useState<string | null>(null);
	// An unresolvable URL selection, remembered against the workspace it failed
	// in so that switching workspaces cannot leave a stale notice behind.
	const [missingWorkpiece, setMissingWorkpiece] = useState<{
		workspaceId: string;
		doc: CanvasWorkpieceSelection;
	} | null>(null);
	const [addSourceOpen, setAddSourceOpen] = useState(false);
	const [resourceRailOpen, setResourceRailOpen] = useState(
		(requestedPane ?? (requestedDoc ? "workpiece" : "chat")) === "resources",
	);
	const [chatCollapsed, setChatCollapsed] = useState(() =>
		restoreCanvasChatCollapsed(window.localStorage),
	);
	// A link that asks for a conversation (an unread row, a notification)
	// shows the chat on a wide screen too, without changing the saved choice.
	useEffect(() => {
		if (requestedPane === "chat" && requestedConversation)
			setChatCollapsed(false);
	}, [requestedPane, requestedConversation]);
	const toggleChatCollapsed = () => {
		setChatCollapsed((value) => {
			persistCanvasChatCollapsed(window.localStorage, !value);
			return !value;
		});
	};
	// The open app's status and actions render into the tab row, so the app
	// view keeps one toolbar instead of stacking a second one under the tabs.
	const [workpieceActionsSlot, setWorkpieceActionsSlot] =
		useState<HTMLDivElement | null>(null);
	const [outputsPanelExpanded, setOutputsPanelExpanded] = useState(() =>
		restoreWorkspaceOutputsPanelExpanded(
			window.localStorage,
			window.innerWidth,
		),
	);
	const [focusMode, setFocusMode] = useState(requestedFocus === true);
	// The open app or file's own Share button opens this copy of the dialog.
	const [focusShareOpen, setFocusShareOpen] = useState(false);
	const [mobilePane, setMobilePane] = useState<CanvasMobilePane>(
		requestedPane ?? (requestedDoc ? "workpiece" : "chat"),
	);
	const [openedDocs, setOpenedDocs] = useState<CanvasWorkpieceSelection[]>([]);
	const [closedTabs, setClosedTabs] = useState<
		ReadonlyMap<string, readonly CanvasWorkpieceSelection[]>
	>(() => new Map());
	const narrow = useCanvasNarrow();
	const phone = useCanvasMediaQuery(CANVAS_PHONE_QUERY);
	// The item pane beside the chat. Closing it keeps the tabs and the selected
	// item mounted, so opening it again shows the same thing at once.
	const [stagePaneOpen, setStagePaneOpen] = useState(() => {
		const closedOn = restoreCanvasStageClosed(
			window.localStorage,
			requestedWorkspaceId,
		);
		return (
			closedOn === null ||
			(requestedDoc !== null && canvasDocKey(requestedDoc) !== closedOn)
		);
	});
	// The item the URL last asked for. A different one opens the pane; the same
	// one (a reload, a conversation change) leaves the pane as the person set it.
	const paneRequestKeyRef = useRef<string | null>(
		requestedDoc
			? canvasDocKey(requestedDoc)
			: restoreCanvasStageClosed(window.localStorage, requestedWorkspaceId),
	);
	const paneWorkspaceRef = useRef(requestedWorkspaceId);
	const pendingCloseRef = useRef<{
		key: string;
		timer: ReturnType<typeof setTimeout>;
	} | null>(null);
	const cancelPendingClose = useCallback(() => {
		if (pendingCloseRef.current) clearTimeout(pendingCloseRef.current.timer);
		pendingCloseRef.current = null;
	}, []);
	const openStagePane = useCallback(() => {
		setStagePaneOpen(true);
		persistCanvasStageClosed(window.localStorage, requestedWorkspaceId, null);
	}, [requestedWorkspaceId]);
	/** An item the page selected by itself; it never opens a closed pane. */
	const noteUnaskedSelection = useCallback(
		(key: string) => {
			paneRequestKeyRef.current = key;
			if (
				restoreCanvasStageClosed(window.localStorage, requestedWorkspaceId) !==
				null
			) {
				persistCanvasStageClosed(
					window.localStorage,
					requestedWorkspaceId,
					key,
				);
			}
		},
		[requestedWorkspaceId],
	);
	// The newly opened item whose content fades in once.
	const [enteringKey, setEnteringKey] = useState<string | null>(null);
	const chatPaneRef = useRef<HTMLElement>(null);
	const [chatFocusRequest, setChatFocusRequest] = useState(0);
	useEffect(() => {
		if (chatFocusRequest === 0) return;
		const target =
			chatPaneRef.current?.querySelector<HTMLElement>(
				"textarea:not([disabled])",
			) ??
			document.querySelector<HTMLElement>(
				".workspace-outputs-row[data-selected]",
			);
		target?.focus();
	}, [chatFocusRequest]);
	const [workpieceMode, setWorkpieceMode] = useState<CanvasWorkpieceMode>(
		requestedView ?? "workpiece",
	);
	const [activeConversationId, setActiveConversationId] = useState<
		string | null
	>(requestedConversation ?? null);
	const [stagedPreviewTarget, setStagedPreviewTarget] =
		useState<HTMLDivElement | null>(null);
	const [closeStagedPreview, setCloseStagedPreview] = useState<
		(() => void) | null
	>(null);
	const onStagedPreviewChange = useCallback((close: (() => void) | null) => {
		setCloseStagedPreview(() => close);
	}, []);
	const widgetFollowUpRef = useRef<((content: string) => void) | null>(null);
	const registerWidgetFollowUp = useCallback(
		(send: (content: string) => void) => {
			widgetFollowUpRef.current = send;
		},
		[],
	);
	const sendWidgetFollowUp = useCallback((message: string) => {
		widgetFollowUpRef.current?.(message);
	}, []);
	const [conversationListOpen, setConversationListOpen] = useState(
		requestedConversation === undefined,
	);
	// Every conversation the workspace chat knows; the Agents view reads the
	// ones an agent started from here instead of asking for them again.
	const [chatConversations, setChatConversations] = useState<
		readonly ConversationSummary[]
	>([]);
	// Width/opacity motion is for the later reveal of the stage, never for the
	// first paint: it starts off on mount and arms once the document lists have
	// painted or on the first manual pane change, and pointer resizing switches
	// it off so the drag tracks the cursor.
	const [transitionEnabled, setTransitionEnabled] = useState(false);
	const selectionRequestRef = useRef(0);
	const mountedRef = useRef(true);
	useEffect(
		() => () => {
			mountedRef.current = false;
			cancelPendingClose();
		},
		[cancelPendingClose],
	);
	// Another workspace has its own remembered pane; it appears without motion.
	useEffect(() => {
		if (paneWorkspaceRef.current === requestedWorkspaceId) return;
		paneWorkspaceRef.current = requestedWorkspaceId;
		cancelPendingClose();
		const closedOn = restoreCanvasStageClosed(
			window.localStorage,
			requestedWorkspaceId,
		);
		paneRequestKeyRef.current = closedOn;
		setStagePaneOpen(closedOn === null);
	}, [cancelPendingClose, requestedWorkspaceId]);
	const visitedWorkspaceRef = useRef<string | null>(null);
	const primaryWorkpieceWorkspaceRef = useRef<string | null>(null);
	const openedDocsRef = useRef<CanvasWorkpieceSelection[]>([]);

	const writeCanvasSearch = useCallback(
		(next: CanvasSearch, replace = false) => {
			void navigate({
				search: Object.hasOwn(next, "conversation")
					? next
					: { ...next, conversation: canvasSearch.conversation },
				replace,
			});
		},
		[canvasSearch.conversation, navigate],
	);

	useEffect(() => {
		if (!requestedConversation) return;
		setActiveConversationId(requestedConversation);
		setConversationListOpen(false);
	}, [requestedConversation]);
	const updateOpenedDocs = useCallback(
		(
			update: (
				current: CanvasWorkpieceSelection[],
			) => CanvasWorkpieceSelection[],
		) => {
			setOpenedDocs((current) => {
				const next = update(current);
				openedDocsRef.current = next;
				return next;
			});
		},
		[],
	);

	// The workspace opens its own command palette, with workspace commands and
	// Focus-mode focus restore. It listens on document so it runs before the
	// OS shell's window listener, which skips events already handled here.
	const [paletteOpen, setPaletteOpen] = useState(false);
	const [renamingItemKey, setRenamingItemKey] = useState<string | null>(null);
	const stageContentRef = useRef<HTMLDivElement>(null);
	const paletteReturnFocusRef = useRef<HTMLElement | null>(null);
	const wasPaletteOpenRef = useRef(false);
	useEffect(() => {
		const togglePalette = (event: KeyboardEvent) => {
			const key = event.key.toLowerCase();
			if (
				!event.defaultPrevented &&
				!event.altKey &&
				!event.shiftKey &&
				(event.metaKey || event.ctrlKey) &&
				(key === "k" || key === "p")
			) {
				event.preventDefault();
				setPaletteOpen((open) => {
					if (!open) {
						paletteReturnFocusRef.current =
							document.activeElement instanceof HTMLElement
								? document.activeElement
								: null;
					}
					return !open;
				});
			}
		};
		document.addEventListener("keydown", togglePalette);
		return () => document.removeEventListener("keydown", togglePalette);
	}, []);

	useEffect(() => {
		const wasOpen = wasPaletteOpenRef.current;
		wasPaletteOpenRef.current = paletteOpen;
		if (!wasOpen || paletteOpen) return;
		const preferred = paletteReturnFocusRef.current;
		paletteReturnFocusRef.current = null;
		if (!focusMode) return;
		const restore = () => {
			if (hasOpenOverlay()) return;
			focusWorkspaceFocusModeControl(stageContentRef.current, preferred);
		};
		restore();
		const frame = window.requestAnimationFrame(() => {
			if (
				document.activeElement === null ||
				document.activeElement === document.body ||
				document.activeElement === document.documentElement ||
				!stageContentRef.current?.contains(document.activeElement)
			) {
				restore();
			}
		});
		return () => window.cancelAnimationFrame(frame);
	}, [focusMode, paletteOpen]);

	const leaveFocusMode = useCallback(() => {
		setFocusMode(false);
		writeCanvasSearch({ ...canvasSearch, focus: undefined });
	}, [canvasSearch, writeCanvasSearch]);
	useEffect(() => {
		if (!focusMode || paletteOpen) return;
		const exitFocus = (event: KeyboardEvent) => {
			if (shouldIgnoreEscapeShortcut(event)) return;
			leaveFocusMode();
		};
		window.addEventListener("keydown", exitFocus);
		return () => window.removeEventListener("keydown", exitFocus);
	}, [focusMode, leaveFocusMode, paletteOpen]);

	const {
		workspaces,
		selectedWorkspace,
		workspaceId,
		operationalContext,
		repositoryTitles,
		canAttachEditor,
		chatViewOnly,
		canAuthorWorkspace,
		selectWorkspace,
		preferredAppId,
		appNavigationPending,
		outputLibrary,
		resources,
		gadgets,
		outputs,
		tabDetailsPending,
		documentsLoaded,
		uploadedFiles,
		mediaFiles,
		linkedOutputEditors,
		outputEditors,
		outputEditorsReady,
		namedApps,
		selectedApp,
		openingOutputId,
		documentCount,
		selectedGadgetDetail,
		selectedIsRuntimeApp,
		selectedDraftCount,
		selectedSavesAppState,
		selectedAppDataVisible,
		selectedMediaKind,
		selectedOutputKind,
		selectedOutput,
	} = useCanvasWorkspaceData({
		requestedWorkspaceId,
		queryClient,
		navigate,
		requestedPane,
		requestedDoc,
		requestedDocs,
		selectedDoc,
		setSelectedDoc,
		setMissingWorkpiece,
		setResourceRailOpen,
		setFocusMode,
		setMobilePane,
		openedDocs,
		cancelPendingClose,
		setWorkpieceMode,
		activeConversationId,
		setTransitionEnabled,
		selectionRequestRef,
		visitedWorkspaceRef,
		updateOpenedDocs,
	});
	// While this workspace is on screen, chat notifications for it are not sent.
	const pushVisibilityRef = usePushConversation(
		workspaceId ? `workspace:${workspaceId}` : null,
	);
	const [chatAt, setChatAt] = useState(0);
	const reportChatActivity = useCallback(() => setChatAt(Date.now()), []);
	const workspaceParticipants = useWorkspacePresence({
		workspaceId,
		location: {
			surface: "canvas",
			...(selectedApp
				? {
						artifactKind: "gadget" as const,
						artifactId: selectedApp.id,
						artifactLabel: selectedApp.name,
					}
				: selectedOutput
					? {
							artifactKind: "output" as const,
							artifactId: selectedOutput.id,
							artifactLabel: selectedOutput.title,
						}
					: {}),
			selectionLabel:
				mobilePane === "workpiece" || mobilePane === "files"
					? "Files"
					: mobilePane === "resources"
						? OS_COPY.workspace.overview
						: mobilePane === "work"
							? "Work"
							: mobilePane === "agents"
								? "Agents"
								: "Chat",
			...(chatAt ? { chatAt } : {}),
		},
	});

	const { removeUnavailableDocs } = useCanvasDocReconciliation({
		queryClient,
		canvasSearch,
		requestedView,
		requestedPane,
		requestedFocus,
		requestedDoc,
		requestedDocs,
		selectedDoc,
		setSelectedDoc,
		setMissingWorkpiece,
		setResourceRailOpen,
		setFocusMode,
		setMobilePane,
		setOpenedDocs,
		closedTabs,
		setClosedTabs,
		narrow,
		paneRequestKeyRef,
		cancelPendingClose,
		openStagePane,
		noteUnaskedSelection,
		setWorkpieceMode,
		selectionRequestRef,
		mountedRef,
		primaryWorkpieceWorkspaceRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		workspaceId,
		canAuthorWorkspace,
		preferredAppId,
		appNavigationPending,
		gadgets,
		outputs,
		tabDetailsPending,
		linkedOutputEditors,
		outputEditors,
		outputEditorsReady,
	});

	const {
		openedDocsSearch,
		openCanvasDoc,
		selectGadget,
		selectOutput,
		openChatOutput,
	} = createCanvasDocActions({
		queryClient,
		navigate,
		setSelectedDoc,
		setNewEditorId,
		setMissingWorkpiece,
		setResourceRailOpen,
		setFocusMode,
		setMobilePane,
		paneRequestKeyRef,
		pendingCloseRef,
		cancelPendingClose,
		openStagePane,
		setEnteringKey,
		setWorkpieceMode,
		closeStagedPreview,
		selectionRequestRef,
		mountedRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		workspaceId,
		outputs,
		outputEditors,
	});
	// Another pane handing text to the chat (an app's errors) shows the chat
	// with its message box, without changing the saved choice. Someone who
	// can only view the workspace has no message box to hand it to.
	useEffect(() => {
		if (workspaceId === null || chatViewOnly) return;
		return hostWorkspaceChatDrafts(workspaceId, () => {
			setFocusMode(false);
			setChatCollapsed(false);
			setConversationListOpen(false);
			setMobilePane("chat");
		});
	}, [workspaceId, chatViewOnly]);
	// The chat opens an app it created the same way the stage opens an editor.
	const chatOutputLinks = {
		openOutput: (outputId: string) => void openChatOutput(outputId, true),
		openEditor: (gadgetId: string) => void selectGadget(gadgetId),
	};
	const stageOutputLinks = chatOutputLinks;

	const showCanvasResources = () => {
		setTransitionEnabled(true);
		openStagePane();
		setFocusMode(false);
		setResourceRailOpen(true);
		setMobilePane("resources");
		writeCanvasSearch({ ...canvasSearch, pane: "resources", focus: undefined });
	};

	const outputsPanelItems = useMemo(
		() =>
			workspaceOutputsPanelItems(
				outputs.data?.items ?? [],
				gadgets.data?.items ?? [],
				linkedOutputEditors,
				uploadedFiles,
			),
		[
			gadgets.data?.items,
			linkedOutputEditors,
			uploadedFiles,
			outputs.data?.items,
		],
	);
	const outputsPanelList = {
		items: outputsPanelItems,
		participants: workspaceParticipants,
		loading:
			workspaceId !== null &&
			(outputs.isPending ||
				gadgets.isPending ||
				resources.isPending ||
				outputLibrary.isPending),
		error: outputs.isError,
		onRetry: () => void outputs.refetch(),
		retrying: outputs.isFetching,
		selectedDoc: selectedDoc?.type === "repository" ? null : selectedDoc,
	};
	const openOutputsPanelItem = (doc: CanvasDocSelection) => {
		setTransitionEnabled(true);
		if (doc.type === "gadget") void selectGadget(doc.id);
		else selectOutput(doc.id);
	};
	const openNewOfficeEditor = (gadgetId: string) => {
		setTransitionEnabled(true);
		selectionRequestRef.current += 1;
		openCanvasDoc({ type: "gadget", id: gadgetId });
		setNewEditorId(gadgetId);
	};
	const openOutputsPanelItemInBackground = (item: CanvasDocSelection) => {
		const editorId =
			item.type === "output" ? outputEditors.get(item.id) : undefined;
		const doc = editorId ? { type: "gadget" as const, id: editorId } : item;
		const current = openedDocsRef.current;
		if (current.some((open) => canvasDocKey(open) === canvasDocKey(doc)))
			return;
		const next = [...current, doc];
		openedDocsRef.current = next;
		setOpenedDocs(next);
		if (requestedDoc)
			writeCanvasSearch(
				{ ...canvasSearch, workpieces: openedDocsSearch(next) },
				true,
			);
	};
	const changeOutputsPanelExpanded = (expanded: boolean) => {
		setOutputsPanelExpanded(expanded);
		persistWorkspaceOutputsPanelExpanded(window.localStorage, expanded);
	};
	/** A pane choice from the phone switcher or the Files rail. */
	const showPane = (pane: CanvasMobilePane) => {
		closeStagedPreview?.();
		setTransitionEnabled(true);
		if (pane !== "chat" && pane !== "files") openStagePane();
		// A wide screen always shows the Files rail; asking for it unfolds it.
		if (pane === "files" && !narrow) setOutputsPanelExpanded(true);
		setMobilePane(pane);
		setResourceRailOpen(pane === "resources");
		if (pane !== "workpiece") setFocusMode(false);
		writeCanvasSearch({
			...canvasSearch,
			pane,
			focus: pane === "workpiece" ? canvasSearch.focus : undefined,
		});
	};
	const togglePalettePane = (pane: "chat" | "files") => {
		if (narrow) {
			const otherPane = pane === "chat" ? "files" : "chat";
			showPane(
				mobilePane !== pane ? pane : selectedDoc ? "workpiece" : otherPane,
			);
			return;
		}
		if (focusMode) leaveFocusMode();
		if (pane === "files")
			changeOutputsPanelExpanded(focusMode || !outputsPanelExpanded);
		else if (!focusMode || chatCollapsed) toggleChatCollapsed();
	};
	/** A run in the Agents view: its conversation opens in the chat. */
	const openAgentRun = (conversationId: string) => {
		setTransitionEnabled(true);
		setActiveConversationId(conversationId);
		setConversationListOpen(false);
		setChatCollapsed(false);
		if (narrow) {
			setMobilePane("chat");
			setResourceRailOpen(false);
		}
		writeCanvasSearch({
			...canvasSearch,
			conversation: conversationId,
			pane: narrow ? "chat" : canvasSearch.pane,
		});
	};
	const selectWorkpieceMode = (mode: CanvasWorkpieceMode) => {
		setTransitionEnabled(true);
		openStagePane();
		setWorkpieceMode(mode);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		writeCanvasSearch({
			...canvasSearch,
			view: mode === "workpiece" ? undefined : mode,
			pane: "workpiece",
		});
	};
	const enterFocusMode = () => {
		setFocusMode(true);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		writeCanvasSearch({ ...canvasSearch, pane: "workpiece", focus: true });
	};

	const unresolvedWorkpiece =
		missingWorkpiece && missingWorkpiece.workspaceId === workspaceId
			? missingWorkpiece.doc
			: null;
	const simpleMode = isCanvasSimpleMode({
		documentsLoaded,
		documentCount,
		requestedDoc,
		requestedPane,
		unresolvedWorkpiece,
	});
	/**
	 * `pane` is a mobile/override param. A conversation change writes it only
	 * when a workpiece is open — there the URL reconciliation would otherwise
	 * flip the phone back to the workpiece — and never on a document-less
	 * workspace, where an explicit pane would end the chat-first layout.
	 */
	const conversationPane = selectedDoc ? "chat" : canvasSearch.pane;

	const workspaceMissing =
		workspaces.data !== undefined && workspaceId === null;
	const canvasView = canvasColumnView({
		pane: mobilePane,
		libraryOpen: resourceRailOpen,
		hasSelection: selectedDoc !== null,
		unresolvedWorkpiece: unresolvedWorkpiece !== null,
		workspaceMissing,
	});
	/*
	 * One closed state for the side panel: nothing to show in it, or a panel
	 * the person closed. A phone shows one pane at a time instead, and a notice
	 * the panel has to deliver keeps it open.
	 */
	const stageOpen =
		closeStagedPreview !== null ||
		(!simpleMode &&
			canvasView !== null &&
			(narrow ||
				stagePaneOpen ||
				focusMode ||
				workspaceMissing ||
				unresolvedWorkpiece !== null));
	// Unread chat and files for this workspace. It is re-read when this tab or
	// another person's tab reports chat activity, and when a file is saved.
	const peerChatAt = workspaceParticipants.reduce(
		(latest, participant) =>
			Math.max(latest, participant.location?.chatAt ?? 0),
		0,
	);
	const chatCollapsedActive = chatCollapsed && stageOpen && !closeStagedPreview;
	const visibleMobilePane = closeStagedPreview ? "workpiece" : mobilePane;
	const chatHidden = narrow
		? visibleMobilePane !== "chat"
		: chatCollapsedActive;
	const viewportWidth = useSyncExternalStore(
		subscribeCanvasWidth,
		() => window.innerWidth,
	);
	const filesVisible =
		workspaceId !== null && outputsPanelExpanded && !narrow && !focusMode;
	const filesPanel = useCanvasPanelResize({
		storageKey: CANVAS_FILES_WIDTH_KEY,
		defaultWidth: CANVAS_FILES_WIDTH_DEFAULT,
		minWidth: CANVAS_FILES_WIDTH_MIN,
		maxWidth: Math.max(
			CANVAS_FILES_WIDTH_MIN,
			Math.min(
				CANVAS_FILES_WIDTH_MAX,
				viewportWidth - CANVAS_CHAT_AND_DIVIDER_WIDTH - CANVAS_PANEL_WIDTH_MIN,
			),
		),
		visible: filesVisible,
	});
	const sidePanel = useCanvasPanelResize({
		storageKey: CANVAS_PANEL_WIDTH_KEY,
		defaultWidth: CANVAS_PANEL_WIDTH_DEFAULT,
		minWidth: CANVAS_PANEL_WIDTH_MIN,
		maxWidth: clampCanvasPanelWidth(
			CANVAS_PANEL_WIDTH_MAX,
			viewportWidth,
			filesVisible
				? Math.max(
						CANVAS_CHAT_MIN_WIDTH,
						CANVAS_CHAT_AND_DIVIDER_WIDTH + filesPanel.width,
					)
				: CANVAS_CHAT_MIN_WIDTH,
		),
		visible: stageOpen && !chatCollapsedActive && !narrow && !focusMode,
	});
	const resizingPanel = sidePanel.dragging || filesPanel.dragging;
	const [caughtUpChat, setCaughtUpChat] = useState<CaughtUpChat | null>(null);
	const { unread, firstUnread } = useWorkspaceUnread(workspaceId ?? "", {
		enabled: workspaceId !== null,
		signal: `${chatAt}:${peerChatAt}`,
		viewing: {
			conversationId:
				chatHidden || conversationListOpen ? null : activeConversationId,
			chatCaughtUp:
				caughtUpChat !== null &&
				caughtUpChat.workspaceId === workspaceId &&
				caughtUpChat.conversationId === activeConversationId,
			outputId:
				selectedOutput && (!narrow || mobilePane === "workpiece")
					? selectedOutput.id
					: null,
		},
	});
	const unreadFiles = useMemo(
		() => new Set(unread?.fileIds ?? []),
		[unread?.fileIds],
	);
	const unreadByConversation = useMemo(
		() =>
			new Map(
				(unread?.conversations ?? []).map((entry) => [
					entry.conversationId,
					entry.count,
				]),
			),
		[unread?.conversations],
	);
	const chatNotifications = useMemo(
		() =>
			workspaceId && unread
				? {
						on: new Set(unread.notifyingConversationIds),
						set: (conversationId: string, on: boolean) =>
							setChatNotifications(queryClient, {
								workspaceId,
								conversationId,
								on,
							}),
					}
				: undefined,
		[queryClient, unread, workspaceId],
	);

	const {
		closeStage,
		closeCanvasDoc,
		closeOtherCanvasDocs,
		closeCanvasDocsToRight,
		closeAllCanvasDocs,
		selectCanvasTab,
		selectAdjacentCanvasTab,
		selectCanvasTabAt,
		reopenCandidate,
		reopenCanvasTab,
		moveCanvasDoc,
	} = useCanvasTabActions({
		requestedWorkspaceId,
		canvasSearch,
		selectedDoc,
		setSelectedDoc,
		setResourceRailOpen,
		focusMode,
		setFocusMode,
		setMobilePane,
		openedDocs,
		setOpenedDocs,
		closedTabs,
		setClosedTabs,
		narrow,
		setStagePaneOpen,
		pendingCloseRef,
		cancelPendingClose,
		setChatFocusRequest,
		setWorkpieceMode,
		closeStagedPreview,
		transitionEnabled,
		setTransitionEnabled,
		selectionRequestRef,
		primaryWorkpieceWorkspaceRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		paletteOpen,
		workspaceId,
		openedDocsSearch,
		openCanvasDoc,
		showPane,
		togglePalettePane,
		canvasView,
		stageOpen,
	});

	const renameItemFor = (
		doc: CanvasWorkpieceSelection,
	): WorkspaceMenuItem | undefined => {
		if (doc.type === "repository" || outputsPanelList.loading) return;
		const gadgetId = doc.type === "gadget" ? doc.id : doc.linkedGadgetId;
		// If editor bindings could not load, a gadget might still belong to a file.
		if (gadgetId && resources.isError) return;
		const item = outputsPanelItems.find((item) =>
			gadgetId
				? (item.doc.type === "gadget" && item.doc.id === gadgetId) ||
					item.mediaEditorId === gadgetId
				: item.outputId === doc.id,
		);
		if (!item) return;
		return { ...item, gadgetId: item.outputId ? undefined : gadgetId };
	};
	const breadcrumbTitle = selectedApp?.name ?? selectedOutput?.title;
	const breadcrumbItem =
		canAuthorWorkspace && selectedDoc ? renameItemFor(selectedDoc) : undefined;
	const breadcrumbItemKey =
		breadcrumbItem?.outputId ?? breadcrumbItem?.gadgetId;
	const {
		opensInEditor,
		selectedEditedOutputId,
		selectedShareItem,
		selectedFileEditorKind,
		shownWorkpieceMode,
		fileEditorIds,
		gadgetTabs,
		workpieceViewControls,
	} = useCanvasWorkpieceEditor({
		queryClient,
		canvasSearch,
		selectedDoc,
		setSelectedDoc,
		openedDocs,
		phone,
		workpieceMode,
		mountedRef,
		openedDocsRef,
		writeCanvasSearch,
		updateOpenedDocs,
		workspaceId,
		operationalContext,
		canAttachEditor,
		outputs,
		mediaFiles,
		outputEditors,
		outputEditorsReady,
		selectedIsRuntimeApp,
		selectedDraftCount,
		selectedAppDataVisible,
		selectedMediaKind,
		selectedOutputKind,
		selectWorkpieceMode,
	});
	const showSelectedGadget =
		selectedDoc?.type === "gadget" &&
		workpieceMode !== "connections" &&
		workpieceMode !== "activity" &&
		workpieceMode !== "change-records" &&
		shownWorkpieceMode !== "data" &&
		shownWorkpieceMode !== "operations" &&
		(!narrow || mobilePane === "workpiece");

	// The Overview, Work and Agents open from the Files rail only; the menu
	// keeps what belongs to the open item.
	const openFile =
		selectedOutput ??
		outputs.data?.items.find((output) => output.id === selectedEditedOutputId);
	const archiveFile = useOutputArchiveAction(
		openFile?.status === "active" && canAuthorWorkspace
			? { outputId: openFile.id, title: openFile.title, workspaceId }
			: null,
	);
	const workspaceMenuItems = selectedDoc ? (
		<>
			<DropdownMenuItem onClick={() => selectWorkpieceMode("connections")}>
				<Plugs size={14} /> Connections
			</DropdownMenuItem>
			<DropdownMenuItem onClick={() => selectWorkpieceMode("activity")}>
				<ListChecks size={14} /> Review changes
			</DropdownMenuItem>
			<DropdownMenuItem onClick={() => selectWorkpieceMode("change-records")}>
				<ListChecks size={14} /> Change records
			</DropdownMenuItem>
			{archiveFile ? (
				<DropdownMenuItem
					disabled={archiveFile.disabled}
					onClick={archiveFile.onSelect}
				>
					{archiveFile.icon} {archiveFile.label}
				</DropdownMenuItem>
			) : null}
		</>
	) : undefined;
	// The open conversation has a turn working; a bar across the top says so.
	const agentWorking =
		activeConversationId !== null &&
		chatConversations.some(
			(conversation) =>
				conversation.id === activeConversationId && conversation.running,
		);

	const page = (
		<UnreadFilesContext.Provider value={unreadFiles}>
			<Page
				fullHeight
				width="bleed"
				className="canvas-surface"
				data-canvas-focus={focusMode || undefined}
				data-chat-collapsed={chatCollapsedActive || undefined}
				data-mobile-pane={visibleMobilePane}
				data-resource-rail-open={resourceRailOpen}
				data-resizing-panel={resizingPanel || undefined}
				data-simple-mode={simpleMode && !closeStagedPreview}
				data-file-editor={opensInEditor || openingOutputId ? "" : undefined}
				data-stage-open={stageOpen}
				data-canvas-transition={transitionEnabled && !resizingPanel}
			>
				<PageHeader className="canvas-workspace-header">
					<CanvasHeader
						surface={surface}
						organizationWorkspace={organizationWorkspace}
						navigate={navigate}
						chatCollapsed={chatCollapsed}
						toggleChatCollapsed={toggleChatCollapsed}
						outputsPanelExpanded={outputsPanelExpanded}
						activeConversationId={activeConversationId}
						renamingItemKey={renamingItemKey}
						setRenamingItemKey={setRenamingItemKey}
						selectedWorkspace={selectedWorkspace}
						workspaceId={workspaceId}
						selectWorkspace={selectWorkspace}
						selectedApp={selectedApp}
						selectedOutput={selectedOutput}
						workspaceParticipants={workspaceParticipants}
						openOutputsPanelItem={openOutputsPanelItem}
						changeOutputsPanelExpanded={changeOutputsPanelExpanded}
						enterFocusMode={enterFocusMode}
						canvasView={canvasView}
						stageOpen={stageOpen}
						unread={unread}
						breadcrumbTitle={breadcrumbTitle}
						breadcrumbItem={breadcrumbItem}
						breadcrumbItemKey={breadcrumbItemKey}
						selectedShareItem={selectedShareItem}
						workspaceMenuItems={workspaceMenuItems}
					/>
				</PageHeader>
				<div
					className="canvas-workbench min-w-0"
					style={
						{ "--canvas-files-width": `${filesPanel.width}px` } as CSSProperties
					}
				>
					{agentWorking ? (
						<Progress
							aria-label="The agent is working"
							className="canvas-working-bar"
							value={null}
						/>
					) : null}
					<Dialog
						open={workspaceId !== null && addSourceOpen}
						onOpenChange={setAddSourceOpen}
					>
						<DialogContent size="lg">
							<DialogHeader>
								<DialogTitle>Add a connected source</DialogTitle>
								<DialogDescription>
									Attach an account or file from a connected app. Tedis still
									need permission and approval to use it.
								</DialogDescription>
							</DialogHeader>
							{workspaceId !== null ? (
								<Suspense fallback={<CanvasStagePending />}>
									<WorkspaceConnectionsBody
										workspaceId={workspaceId}
										documentType={null}
									/>
								</Suspense>
							) : null}
						</DialogContent>
					</Dialog>
					{/* In view whenever this workspace is, whichever pane shows. */}
					<div
						aria-hidden
						className="pointer-events-none absolute size-px"
						ref={pushVisibilityRef}
					/>
					<CanvasChatColumn
						canvasSearch={canvasSearch}
						chatPaneRef={chatPaneRef}
						activeConversationId={activeConversationId}
						setActiveConversationId={setActiveConversationId}
						stagedPreviewTarget={stagedPreviewTarget}
						onStagedPreviewChange={onStagedPreviewChange}
						registerWidgetFollowUp={registerWidgetFollowUp}
						conversationListOpen={conversationListOpen}
						setConversationListOpen={setConversationListOpen}
						setChatConversations={setChatConversations}
						writeCanvasSearch={writeCanvasSearch}
						workspaceId={workspaceId}
						chatViewOnly={chatViewOnly}
						reportChatActivity={reportChatActivity}
						chatOutputLinks={chatOutputLinks}
						showCanvasResources={showCanvasResources}
						showPane={showPane}
						simpleMode={simpleMode}
						conversationPane={conversationPane}
						chatHidden={chatHidden}
						setCaughtUpChat={setCaughtUpChat}
						firstUnread={firstUnread}
						unreadByConversation={unreadByConversation}
						chatNotifications={chatNotifications}
					/>
					{/* Stays in place while the pane is closed, so its width can animate. */}
					<div
						{...sidePanel.separator}
						aria-label="Resize side panel"
						className="canvas-chat-resizer"
					/>
					<CanvasStagePane
						queryClient={queryClient}
						navigate={navigate}
						canvasSearch={canvasSearch}
						selectedDoc={selectedDoc}
						newEditorId={newEditorId}
						setNewEditorId={setNewEditorId}
						setAddSourceOpen={setAddSourceOpen}
						setResourceRailOpen={setResourceRailOpen}
						workpieceActionsSlot={workpieceActionsSlot}
						setWorkpieceActionsSlot={setWorkpieceActionsSlot}
						focusMode={focusMode}
						setFocusMode={setFocusMode}
						setFocusShareOpen={setFocusShareOpen}
						mobilePane={mobilePane}
						setMobilePane={setMobilePane}
						openedDocs={openedDocs}
						narrow={narrow}
						enteringKey={enteringKey}
						setEnteringKey={setEnteringKey}
						workpieceMode={workpieceMode}
						setStagedPreviewTarget={setStagedPreviewTarget}
						closeStagedPreview={closeStagedPreview}
						sendWidgetFollowUp={sendWidgetFollowUp}
						chatConversations={chatConversations}
						writeCanvasSearch={writeCanvasSearch}
						stageContentRef={stageContentRef}
						workspaces={workspaces}
						selectedWorkspace={selectedWorkspace}
						workspaceId={workspaceId}
						repositoryTitles={repositoryTitles}
						canAuthorWorkspace={canAuthorWorkspace}
						outputLibrary={outputLibrary}
						resources={resources}
						gadgets={gadgets}
						outputs={outputs}
						mediaFiles={mediaFiles}
						namedApps={namedApps}
						openingOutputId={openingOutputId}
						selectedGadgetDetail={selectedGadgetDetail}
						selectedIsRuntimeApp={selectedIsRuntimeApp}
						selectedSavesAppState={selectedSavesAppState}
						selectedMediaKind={selectedMediaKind}
						workspaceParticipants={workspaceParticipants}
						removeUnavailableDocs={removeUnavailableDocs}
						selectGadget={selectGadget}
						selectOutput={selectOutput}
						stageOutputLinks={stageOutputLinks}
						showCanvasResources={showCanvasResources}
						openNewOfficeEditor={openNewOfficeEditor}
						openAgentRun={openAgentRun}
						selectWorkpieceMode={selectWorkpieceMode}
						unresolvedWorkpiece={unresolvedWorkpiece}
						simpleMode={simpleMode}
						canvasView={canvasView}
						stageOpen={stageOpen}
						sidePanel={sidePanel}
						closeStage={closeStage}
						closeCanvasDoc={closeCanvasDoc}
						closeOtherCanvasDocs={closeOtherCanvasDocs}
						closeCanvasDocsToRight={closeCanvasDocsToRight}
						closeAllCanvasDocs={closeAllCanvasDocs}
						selectCanvasTab={selectCanvasTab}
						moveCanvasDoc={moveCanvasDoc}
						renameItemFor={renameItemFor}
						opensInEditor={opensInEditor}
						selectedFileEditorKind={selectedFileEditorKind}
						shownWorkpieceMode={shownWorkpieceMode}
						fileEditorIds={fileEditorIds}
						gadgetTabs={gadgetTabs}
						showSelectedGadget={showSelectedGadget}
						workpieceViewControls={workpieceViewControls}
					/>
					<div
						{...filesPanel.separator}
						aria-controls={
							filesVisible ? WORKSPACE_OUTPUTS_PANEL_ID : undefined
						}
						aria-label="Resize files panel"
						className="canvas-files-resizer"
						hidden={!filesVisible}
					/>
					{workspaceId !== null ? (
						<WorkspaceOutputsPanel
							{...outputsPanelList}
							canRename={canAuthorWorkspace}
							workspaceId={workspaceId}
							expanded={narrow || outputsPanelExpanded}
							canvasView={
								canvasView === "library" ||
								canvasView === "work" ||
								canvasView === "agents"
									? canvasView
									: null
							}
							onBrowseLibrary={showCanvasResources}
							onOpenWork={() => showPane("work")}
							onOpenAgents={() => showPane("agents")}
							onSelect={openOutputsPanelItem}
							onOfficeEditorCreated={openNewOfficeEditor}
							onOpenInBackground={openOutputsPanelItemInBackground}
							onOpenAppDraft={(gadgetId) =>
								openCanvasDoc({ type: "gadget", id: gadgetId }, "edit")
							}
							onMoved={(items) =>
								removeUnavailableDocs((doc) =>
									items.some((item) =>
										doc.type === "output"
											? doc.id === item.outputId
											: doc.type === "gadget" &&
												(doc.id === item.doc.id ||
													doc.id === item.mediaEditorId),
									),
								)
							}
						/>
					) : null}
				</div>
				{/* A phone shows one pane at a time and switches at the bottom, where
			    the thumb is. Files holds the list and whatever opens from it. */}
				<CanvasPaneSwitcher
					onChange={(tab) =>
						showPane(
							tab === "chat" ? "chat" : selectedDoc ? "workpiece" : "files",
						)
					}
					tab={canvasPhoneTab(visibleMobilePane)}
					unreadChat={unread?.chat}
					unreadFiles={unread?.files}
				/>
				{focusShareOpen && selectedWorkspace ? (
					<WorkspaceShareDialog
						workspaceId={selectedWorkspace.id}
						workspaceName={selectedWorkspace.name}
						visibility={selectedWorkspace.visibility}
						item={selectedShareItem}
						initialScope="item"
						open
						onOpenChange={setFocusShareOpen}
					/>
				) : null}
			</Page>
		</UnreadFilesContext.Provider>
	);
	return (
		<AppRuntimeDraftProvider scope={workspaceId ?? "none"}>
			<WorkspaceChatFocusProvider
				scope={workspaceId}
				activeAppId={
					showSelectedGadget && stageOpen ? selectedDoc.id : undefined
				}
			>
				<KeepAliveProvider>{page}</KeepAliveProvider>
			</WorkspaceChatFocusProvider>
			{paletteOpen ? (
				<Suspense fallback={null}>
					<OsCommandPalette
						open={paletteOpen}
						onOpenChange={setPaletteOpen}
						workspaceName={selectedWorkspace?.name}
						workspaceActions={{
							closeTab: selectedDoc
								? () => closeCanvasDoc(canvasDocKey(selectedDoc))
								: undefined,
							reopenTab:
								reopenCandidate || pendingCloseRef.current
									? reopenCanvasTab
									: undefined,
							previousTab:
								openedDocs.length > 1
									? () => selectAdjacentCanvasTab(-1)
									: undefined,
							nextTab:
								openedDocs.length > 1
									? () => selectAdjacentCanvasTab(1)
									: undefined,
							selectTabAt: selectCanvasTabAt,
							tabCount: openedDocs.length,
							rename: breadcrumbItemKey
								? () => {
										if (focusMode) leaveFocusMode();
										setRenamingItemKey(breadcrumbItemKey);
									}
								: undefined,
							toggleChat:
								narrow || stageOpen
									? () => togglePalettePane("chat")
									: undefined,
							toggleFiles: () => togglePalettePane("files"),
							toggleFocus:
								canvasView === "doc" && stageOpen
									? focusMode
										? leaveFocusMode
										: enterFocusMode
									: undefined,
							focused: focusMode,
						}}
					/>
				</Suspense>
			) : null}
		</AppRuntimeDraftProvider>
	);
}

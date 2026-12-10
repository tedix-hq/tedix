import { EntityAvatar } from "@/shared/entity-avatar";
import { WorkspaceChangeRecordsPanel } from "@/components/workspace-change-records-panel";
import { WithTooltip } from "@/components/kumo/tooltip";
import { AppRuntimeDraftProvider } from "@/components/app-runtime-draft-store";
import { KeepAliveProvider } from "@/components/keep-alive";
import {
	workspaceOutputEditors,
	workspaceMediaFiles,
	workspaceUploadedFiles,
	workspaceAppTitles,
} from "@/lib/workspace-output-editors";
import "./canvas-page.css";
import "./output-views.css";
import { OrganizationMark } from "@/shared/organization-mark";
import { useOsWorkspaceDirectory } from "@/components/os-organization-identity";
import {
	ArrowLeft,
	ArrowsOut,
	ChatCircle,
	FileX,
	ListChecks,
	FolderOpen,
	Plugs,
	X,
} from "@phosphor-icons/react";
import type {
	OsGadget,
	OsGadgetManifest,
	OsOutputKind,
	OsWorkspace,
} from "@tedix/api-contract/schemas/os-workspaces";
import {
	isCancelledError,
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { getOsSurface } from "@/lib/os-navigation";
import {
	type ComponentProps,
	type CSSProperties,
	type HTMLAttributes,
	type PointerEvent,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useEffectEvent,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { CanvasStagePending } from "@/routes/-pending";
import { EditorOpening } from "@/components/app-loading";
import { AppDataBrowser } from "@/components/app-data-browser";
import { AppOperationsList } from "@/components/app-operations-list";
import { AppReviewRounds } from "@/components/app-review-rounds";
import { CanvasProposals } from "@/components/canvas-proposals";
import { CanvasPresence } from "@/components/canvas-presence";
import { CanvasResourceRail } from "@/components/canvas-resource-rail";
import { useOutputArchiveAction } from "@/components/output-file-actions";
import {
	CANVAS_WORKPIECE_PANEL_ID,
	CanvasWorkpieceTabs,
	CanvasWorkpieceViewMenu,
	canvasWorkpieceModeOptions,
	canvasWorkpieceTabId,
	workspaceShortcutLabel,
} from "@/components/canvas-workpiece-tabs";
import { CanvasWorkspaceControls } from "@/components/canvas-workspace-controls";
import { WorkspaceShareDialog } from "@/components/workspace-share-dialog";
import { useAppDrafts } from "@/components/app-runtime-drafts";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import {
	GADGET_STATE_READ,
	GADGET_STATE_WRITE,
} from "@tedix/api-contract/schemas/os-gadget-state";
import { outputWorkshopKindLabel } from "@/components/output-workshop";
import { ApprovalNotifications } from "@/components/approval-notifications";
import { ChatOutputLinkContext } from "@/components/chat-markdown";
import { WorkspaceChat } from "@/components/workspace-chat";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Breadcrumbs } from "@/components/kumo/breadcrumbs";
import {
	WorkspaceItemRenameInput,
	type WorkspaceMenuItem,
} from "@/components/workspace-item-menu";
import { Toolbar } from "@/components/kumo/toolbar";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import {
	Page,
	PageActions,
	PageHeader,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Progress } from "@/components/kumo/progress";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import {
	CanvasPaneSwitcher,
	canvasPhoneTab,
} from "@/components/canvas-pane-switcher";
import { TransportStatus } from "@/components/transport-status";
import {
	persistWorkspaceOutputsPanelExpanded,
	restoreWorkspaceOutputsPanelExpanded,
	WORKSPACE_OUTPUTS_PANEL_ID,
	WorkspaceOutputsPanel,
	workspaceOutputsPanelItems,
} from "@/components/workspace-outputs-panel";
import { useAppEditTools } from "@/components/app-edit-webmcp-tools";
import { useWorkspaceWebMcpTools } from "@/components/workspace-webmcp-tools";
import { osApi } from "@/lib/api";
import {
	canvasDocFromSearch,
	canvasDocsFromSearch,
	canvasDocsSearchValue,
	canvasDocKey,
	canvasModeIsValidForDoc,
	type CanvasDocSelection,
	type CanvasWorkpieceSelection,
	type CanvasMobilePane,
	type CanvasSearch,
	type CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import {
	persistCanvasPhonePane,
	restoreCanvasPhonePane,
} from "@/lib/canvas-phone-pane";
import {
	activeWorkspacesQueryOptions,
	canvasGadgetDetailQueryOptions,
	appRuntimeCodeQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputLibraryQueryOptions,
	canvasOutputsQueryOptions,
	osQueryKeys,
	outputDetailQueryOptions,
	workItemDetailQueryOptions,
	workspaceResourcesQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/os-query-options";
import {
	attachOutputEditor,
	outputEditorKind,
} from "@/lib/output-editor-attach";
import { canEditOutputs, outputIdFromHref } from "@/lib/output-navigation";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useWorkspaceTabDetails } from "@/lib/use-workspace-tab-details";
import {
	reportUnavailableWorkspaceItem,
	WORKSPACE_ITEM_ARCHIVED,
	type WorkspaceArchiveTarget,
} from "@/lib/workspace-item-archive";
import { useLiveWorkspace } from "@/lib/use-live-workspace";
import { useWorkspacePresence } from "@/lib/workspace-presence";
import { useWorkspaceRole } from "@/lib/workspace-view-only";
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

// ---------------------------------------------------------------------------
// Stage panels: deferred out of the route's first-paint chunk graph
// ---------------------------------------------------------------------------

/*
 * These panels mount only after someone opens a workpiece. A static import
 * would put them on the route's critical path, because the router cannot
 * render the route until its whole chunk graph has loaded.
 *
 * Eagerly imported, `canvas-doc-panel`'s editor family (output
 * document/sheet/slides, the CodeMirror collab editor, the widget frame) is a
 * large share of the /workspace/$workspaceId graph — downloaded and parsed
 * before the workbench shell could paint, even when no document is open.
 *
 * `lazy` moves them behind the selection that actually needs them. The stage
 * shows loading feedback while the import resolves; nothing else on the route
 * waits.
 */
const CanvasRepositoryWorkpiece = lazy(async () => ({
	default: (await import("@/components/canvas-repository-workpiece"))
		.CanvasRepositoryWorkpiece,
}));
const OsCommandPalette = lazy(async () => ({
	default: (await import("@/components/os-command-palette")).OsCommandPalette,
}));
const CanvasDocPanel = lazy(async () => ({
	default: (await import("@/components/canvas-doc-panel")).CanvasDocPanel,
}));

function CanvasGadgetTab(props: ComponentProps<typeof CanvasDocPanel>) {
	const [opened, setOpened] = useState(props.active);
	if (props.active && !opened) setOpened(true);
	// Background tabs load only on first use. File editors then stay in place
	// until their tabs close so hiding one never moves its iframe.
	if (!props.active && !(opened && props.sharesFile)) return null;
	return (
		<div className={props.active ? "contents" : "hidden"}>
			<Suspense
				fallback={
					props.sharesFile && props.gadgetViewOverride === "preview" ? (
						<EditorOpening workspaceId={props.workspaceId} />
					) : (
						<CanvasStagePending />
					)
				}
			>
				<CanvasDocPanel {...props} />
			</Suspense>
		</div>
	);
}

const CanvasOutputView = lazy(async () => ({
	default: (await import("@/components/canvas-output-view")).CanvasOutputView,
}));
const ConnectionsPanel = lazy(async () => ({
	default: (await import("@/components/apps-page")).ConnectionsPanel,
}));
const WorkspaceResourcesPanel = lazy(async () => ({
	default: (await import("@/components/workspace-resources-panel"))
		.WorkspaceResourcesPanel,
}));
const WorkspaceAppConnections = lazy(async () => ({
	default: (await import("@/components/workspace-app-connections"))
		.WorkspaceAppConnections,
}));
const WorkspaceWorkPanel = lazy(async () => ({
	default: (await import("@/components/workspace-work-panel"))
		.WorkspaceWorkPanel,
}));
const WorkspaceAgentsPanel = lazy(async () => ({
	default: (await import("@/components/workspace-agents-panel"))
		.WorkspaceAgentsPanel,
}));

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export const CANVAS_PANEL_WIDTH_KEY = "tedix-os:canvas-panel-width";
export const CANVAS_PANEL_WIDTH_MIN = 360;
export const CANVAS_PANEL_WIDTH_MAX = 1200;
export const CANVAS_PANEL_WIDTH_DEFAULT = 560;
/**
 * The chat can never be squeezed out: whatever the persisted or dragged panel
 * width, at least this much of the viewport stays with the chat and the Files
 * rail.
 */
export const CANVAS_CHAT_MIN_WIDTH = 400;
const CANVAS_FILES_WIDTH_KEY = "tedix-os:canvas-files-width";
const CANVAS_FILES_WIDTH_MIN = 180;
const CANVAS_FILES_WIDTH_MAX = 480;
const CANVAS_FILES_WIDTH_DEFAULT = 240;
// Match the chat's CSS floor and leave one pixel for its divider.
const CANVAS_CHAT_AND_DIVIDER_WIDTH = 321;

function subscribeCanvasWidth(onChange: () => void) {
	window.addEventListener("resize", onChange);
	return () => window.removeEventListener("resize", onChange);
}

export function clampCanvasPanelWidth(
	width: number,
	viewportWidth: number = typeof window === "undefined"
		? Number.POSITIVE_INFINITY
		: window.innerWidth,
	reservedWidth = CANVAS_CHAT_MIN_WIDTH,
): number {
	const viewportMax = Math.max(
		CANVAS_PANEL_WIDTH_MIN,
		viewportWidth - reservedWidth,
	);
	return Math.max(
		CANVAS_PANEL_WIDTH_MIN,
		Math.min(CANVAS_PANEL_WIDTH_MAX, viewportMax, Math.round(width)),
	);
}

/**
 * The chat-only layout of a workspace that has no document yet — the Workshop
 * "first message" experience: the thread fills the workbench and the stage is
 * not there until something arrives to show in it. An explicit URL choice
 * (`workpiece` or `pane`) and an unresolved `?workpiece=` both opt out, since
 * each names something the stage must say.
 */
export function isCanvasSimpleMode(input: {
	documentsLoaded: boolean;
	documentCount: number;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedPane: CanvasMobilePane | undefined;
	unresolvedWorkpiece: CanvasWorkpieceSelection | null;
}): boolean {
	return (
		input.documentsLoaded &&
		input.documentCount === 0 &&
		input.requestedDoc === null &&
		input.requestedPane === undefined &&
		input.unresolvedWorkpiece === null
	);
}

export const WORKSPACE_CHAT_PANE_ID = "workspace-chat-pane";

/** Whether the person last hid the chat beside an open item; remembered per browser. */
export const CANVAS_CHAT_COLLAPSED_KEY = "tedix-os:canvas-chat-collapsed";

export function restoreCanvasChatCollapsed(
	storage: Pick<Storage, "getItem"> | null,
): boolean {
	try {
		return storage?.getItem(CANVAS_CHAT_COLLAPSED_KEY) === "true";
	} catch {
		return false;
	}
}

export function persistCanvasChatCollapsed(
	storage: Pick<Storage, "setItem"> | null,
	collapsed: boolean,
) {
	try {
		storage?.setItem(CANVAS_CHAT_COLLAPSED_KEY, String(collapsed));
	} catch {
		// Remembering the chat's fold is a convenience; the toggle still works.
	}
}

/**
 * Whether the person closed the item pane in this workspace; remembered per
 * workspace and browser. The stored value is the item that was selected at
 * the time ("" for none), so a reload stays closed while a link to a
 * different item opens the pane.
 */
export const CANVAS_STAGE_CLOSED_KEY_PREFIX = "tedix-os:canvas-stage-closed:";

/** The item the pane was closed on, or null while the pane is open. */
export function restoreCanvasStageClosed(
	storage: Pick<Storage, "getItem"> | null,
	workspaceId: string,
): string | null {
	try {
		return (
			storage?.getItem(`${CANVAS_STAGE_CLOSED_KEY_PREFIX}${workspaceId}`) ??
			null
		);
	} catch {
		return null;
	}
}

export function persistCanvasStageClosed(
	storage: Pick<Storage, "setItem" | "removeItem"> | null,
	workspaceId: string,
	closedOn: string | null,
) {
	try {
		const key = `${CANVAS_STAGE_CLOSED_KEY_PREFIX}${workspaceId}`;
		if (closedOn === null) storage?.removeItem(key);
		else storage?.setItem(key, closedOn);
	} catch {
		// Remembering the pane is a convenience; Close and open still work.
	}
}

/** How long the item pane takes to open or close; matches canvas-page.css. */
const CANVAS_STAGE_MOTION_MS = 200;

/**
 * When a closed pane drops its last tab: a little after the motion, so the
 * work of unmounting the item cannot stall the final frames.
 */
export const CANVAS_STAGE_CLOSE_SETTLE_MS = CANVAS_STAGE_MOTION_MS + 100;

const CANVAS_NARROW_QUERY = "(max-width: 959px)";
/** The phone line canvas-page.css draws its single-row item bar at. */
const CANVAS_PHONE_QUERY = "(max-width: 639px)";

function useCanvasMediaQuery(media: string): boolean {
	const subscribe = useCallback(
		(onChange: () => void) => {
			const query = window.matchMedia?.(media);
			query?.addEventListener("change", onChange);
			return () => query?.removeEventListener("change", onChange);
		},
		[media],
	);
	return useSyncExternalStore(
		subscribe,
		() => window.matchMedia?.(media).matches ?? false,
	);
}

/** A phone-width screen shows one pane at a time from the bottom switcher. */
function useCanvasNarrow(): boolean {
	return useCanvasMediaQuery(CANVAS_NARROW_QUERY);
}

function canvasMotionReduced(): boolean {
	return (
		document.documentElement.dataset.motion === "reduced" ||
		(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false)
	);
}

/** Esc in a field or an editor belongs to it, not to the side panel. */
function isTypingTarget(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		(target.isContentEditable ||
			target.closest("input, textarea, select, .cm-editor") !== null)
	);
}

const OPEN_OVERLAY_SELECTOR =
	'[role="dialog"], [role="menu"], [role="listbox"]';

function isElementVisible(element: HTMLElement): boolean {
	if (
		!element.isConnected ||
		element.closest('[hidden], [inert], [aria-hidden="true"]') !== null
	)
		return false;
	const style = window.getComputedStyle(element);
	return style.display !== "none" && style.visibility !== "hidden";
}

function hasOpenOverlay(): boolean {
	for (const overlay of document.querySelectorAll<HTMLElement>(
		OPEN_OVERLAY_SELECTOR,
	)) {
		if (isElementVisible(overlay)) return true;
	}
	return false;
}

function shouldIgnoreEscapeShortcut(event: KeyboardEvent): boolean {
	return (
		event.key !== "Escape" ||
		event.defaultPrevented ||
		isTypingTarget(event.target) ||
		hasOpenOverlay()
	);
}

const FOCUSABLE_CONTROL_SELECTOR =
	'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isVisibleFocusableControl(
	element: HTMLElement,
	boundary: HTMLElement,
): boolean {
	if (
		!element.isConnected ||
		element.hasAttribute("disabled") ||
		element.getAttribute("aria-disabled") === "true" ||
		element.closest("[hidden], [inert]") !== null
	)
		return false;
	let current: HTMLElement | null = element;
	while (current) {
		const style = window.getComputedStyle(current);
		if (style.display === "none" || style.visibility === "hidden") return false;
		if (current === boundary) break;
		current = current.parentElement;
	}
	return true;
}

function focusWorkspaceFocusModeControl(
	stageContent: HTMLElement | null,
	preferred: HTMLElement | null,
): boolean {
	if (!stageContent) return false;
	if (
		preferred &&
		stageContent.contains(preferred) &&
		preferred.matches(FOCUSABLE_CONTROL_SELECTOR) &&
		isVisibleFocusableControl(preferred, stageContent)
	) {
		preferred.focus();
		return document.activeElement === preferred;
	}
	const exitFocusButton = stageContent.querySelector<HTMLElement>(
		'button[aria-label="Exit focus"]',
	);
	if (
		exitFocusButton &&
		isVisibleFocusableControl(exitFocusButton, stageContent)
	) {
		exitFocusButton.focus();
		return document.activeElement === exitFocusButton;
	}
	for (const candidate of stageContent.querySelectorAll<HTMLElement>(
		FOCUSABLE_CONTROL_SELECTOR,
	)) {
		if (isVisibleFocusableControl(candidate, stageContent)) {
			candidate.focus();
			return document.activeElement === candidate;
		}
	}
	return false;
}

export function restoreCanvasPanelWidth(
	storage: Pick<Storage, "getItem">,
	key = CANVAS_PANEL_WIDTH_KEY,
	defaultWidth = CANVAS_PANEL_WIDTH_DEFAULT,
): number {
	try {
		const stored = Number(storage.getItem(key));
		return Number.isFinite(stored) && stored > 0 ? stored : defaultWidth;
	} catch {
		return defaultWidth;
	}
}

function useCanvasPanelResize({
	storageKey,
	defaultWidth,
	minWidth,
	maxWidth,
	visible,
}: {
	storageKey: string;
	defaultWidth: number;
	minWidth: number;
	maxWidth: number;
	visible: boolean;
}) {
	const [preferredWidth, setPreferredWidth] = useState(() =>
		restoreCanvasPanelWidth(window.localStorage, storageKey, defaultWidth),
	);
	const [dragging, setDragging] = useState(false);
	const drag = useRef<{
		id: number;
		x: number;
		start: number;
		width: number;
	} | null>(null);
	const clamp = (value: number) =>
		Math.max(minWidth, Math.min(maxWidth, Math.round(value)));
	const width = clamp(preferredWidth);

	const persistWidth = (value: number) => {
		const next = clamp(value);
		setPreferredWidth(next);
		try {
			window.localStorage.setItem(storageKey, String(next));
		} catch {
			// Resizing still works with browser storage disabled.
		}
	};

	const stopDragging = (event: PointerEvent<HTMLDivElement>) => {
		if (!drag.current || drag.current.id !== event.pointerId) return;
		const next = drag.current.width;
		drag.current = null;
		setDragging(false);
		persistWidth(next);
	};

	const separator = {
		"aria-hidden": !visible || undefined,
		"aria-orientation": "vertical",
		"aria-valuemax": maxWidth,
		"aria-valuemin": minWidth,
		"aria-valuenow": width,
		"data-dragging": (dragging && visible) || undefined,
		inert: !visible,
		role: "separator",
		tabIndex: visible ? 0 : -1,
		onKeyDown(event) {
			// Both panels are to the right of their divider.
			switch (event.key) {
				case "ArrowLeft":
					persistWidth(width + 24);
					break;
				case "ArrowRight":
					persistWidth(width - 24);
					break;
				case "Home":
					persistWidth(minWidth);
					break;
				case "End":
					persistWidth(maxWidth);
					break;
				default:
					return;
			}
			event.preventDefault();
		},
		onDoubleClick: () => persistWidth(defaultWidth),
		onPointerDown(event) {
			if (event.button !== 0 || drag.current) return;
			drag.current = {
				id: event.pointerId,
				x: event.clientX,
				start: width,
				width,
			};
			try {
				event.currentTarget.setPointerCapture?.(event.pointerId);
			} catch {
				// The pointer can be gone before capture is established.
			}
			setDragging(true);
		},
		onPointerMove(event) {
			const current = drag.current;
			if (!visible || !current || current.id !== event.pointerId) return;
			current.width = clamp(current.start - (event.clientX - current.x));
			setPreferredWidth(current.width);
		},
		onPointerUp: stopDragging,
		onPointerCancel: stopDragging,
		onLostPointerCapture: stopDragging,
	} satisfies HTMLAttributes<HTMLDivElement> & {
		"data-dragging": true | undefined;
	};

	return { width, dragging: dragging && visible, separator };
}

export function nextCanvasDocAfterClose(
	opened: readonly CanvasWorkpieceSelection[],
	closing: string | ReadonlySet<string>,
	selectedKey: string | null,
): CanvasWorkpieceSelection | null {
	const isClosing = (key: string) =>
		typeof closing === "string" ? key === closing : closing.has(key);
	if (!selectedKey || !isClosing(selectedKey)) {
		return opened.find((doc) => canvasDocKey(doc) === selectedKey) ?? null;
	}
	const closingIndex = opened.findIndex(
		(doc) => canvasDocKey(doc) === selectedKey,
	);
	const stays = (doc: CanvasWorkpieceSelection) =>
		!isClosing(canvasDocKey(doc));
	return (
		opened.slice(Math.max(0, closingIndex)).find(stays) ??
		opened.findLast(stays) ??
		null
	);
}

/**
 * The app a populated Workspace opens on when its URL carries no explicit
 * choice: only an app whose manifest sets `navigation.workspaceDefault`.
 * Without one the Workspace opens on its Overview, which shows every app,
 * skill and file; a recently edited file or an editor app is not a front door.
 */
export function primaryCanvasDoc(
	gadgets: readonly Pick<OsGadget, "id">[],
	preferredAppId?: string,
): CanvasDocSelection | null {
	const gadget = gadgets.find((app) => app.id === preferredAppId);
	return gadget ? { type: "gadget", id: gadget.id } : null;
}

/**
 * An app's detail, read through the cache. The library's app cards observe the
 * same query, and opening an app replaces the library with the app: when the
 * cards leave mid-fetch, TanStack Query cancels that fetch for everyone who
 * shared it. One retry starts a fetch of our own, so the app still opens on
 * its linked output rather than its raw manifest.
 */
async function fetchGadgetDetail(
	queryClient: ReturnType<typeof useQueryClient>,
	workspaceId: string,
	gadgetId: string,
	/** False once the page left or chose something else; then no retry. */
	stillWanted: () => boolean,
) {
	const options = canvasGadgetDetailQueryOptions(workspaceId, gadgetId);
	try {
		return await queryClient.fetchQuery(options);
	} catch (error) {
		if (!isCancelledError(error) || !stillWanted()) throw error;
		return queryClient.fetchQuery(options);
	}
}

/** First-party output entries open their semantic editor instead of raw manifest JSON. */
export function linkedOutputIdFromManifest(
	manifest: OsGadgetManifest | null | undefined,
): string | null {
	return outputIdFromHref(manifest?.entry);
}

/**
 * Explain the authority boundary behind the Workspace Connections tab.
 * Gadgets may call tools, while outputs are inert revisioned artifacts. Neither
 * owns a credential: the MCP gateway resolves the active user/tedi grant,
 * policy, and explicit resource arguments for each tool call.
 */
export function workspaceConnectionContext(
	documentType: CanvasDocSelection["type"] | null,
): string {
	if (documentType === null) {
		return "Connect an app, then attach the resources this workspace needs. Tedis can use them only with the required permissions and approvals.";
	}
	return documentType === "gadget"
		? "Connect an app, then attach the resources this workspace needs. This workspace app can use them only with the required permissions and approvals."
		: "This document does not access connected apps itself. Workers need the required permissions to read its sources or update it.";
}

/**
 * Attach resources and manage connected apps for a workspace. The document
 * Connections tab and the Resources pane's "Add source" dialog both render it,
 * so the two entry points share one flow.
 */
function WorkspaceConnectionsBody({
	workspaceId,
	documentType,
	gadgetId,
}: {
	workspaceId: string;
	documentType: CanvasDocSelection["type"] | null;
	/** The open app, whose declared resources lead the tab. */
	gadgetId?: string;
}) {
	const [appsOpen, setAppsOpen] = useState(false);
	const appsRef = useRef<HTMLDivElement>(null);
	const openConnectedApps = () => {
		setAppsOpen(true);
		// After the list has opened, so there is room to scroll it into view.
		requestAnimationFrame(() =>
			appsRef.current?.scrollIntoView?.({ block: "start", behavior: "smooth" }),
		);
	};
	return (
		<>
			{gadgetId ? (
				<Suspense fallback={null}>
					<WorkspaceAppConnections
						workspaceId={workspaceId}
						gadgetId={gadgetId}
						onConnect={openConnectedApps}
					/>
				</Suspense>
			) : null}
			<WorkspaceResourcesPanel workspaceId={workspaceId} />
			<div ref={appsRef} className="canvas-account-connections">
				<Collapsible open={appsOpen} onOpenChange={setAppsOpen}>
					<CollapsibleDefaultTrigger>
						Manage connected apps
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<Text as="p" role="body" tone="secondary">
							Connect an app here, then attach the resources you need above.
						</Text>
						<ConnectionsPanel
							catalogAction
							contextNote={workspaceConnectionContext(documentType)}
						/>
					</CollapsibleDefaultContent>
				</Collapsible>
			</div>
		</>
	);
}

/**
 * A `?workpiece=` param that parses but resolves to nothing in this workspace
 * is a different fact from "nothing selected yet", and the difference is the
 * whole reason a shared link is worth debugging: the target was deleted,
 * archived, or lives in another workspace. Saying "Pick a document" there
 * renders a populated project as an empty one.
 */
export function missingWorkpieceCopy(doc: CanvasWorkpieceSelection): {
	title: string;
	description: string;
} {
	const noun =
		doc.type === "gadget"
			? "app"
			: doc.type === "repository"
				? "repository session"
				: "output";
	return {
		title: `This ${noun} is not in this workspace`,
		description: `Nothing here matches ${noun} ${doc.id}. It was deleted or archived, or it belongs to a different workspace than the link you followed.`,
	};
}

/**
 * What the side panel beside the chat shows. The Overview, Work and Agents
 * open on purpose from the Files rail; otherwise the open item leads. With
 * nothing open the panel has nothing to show and the chat takes the room.
 */
export function canvasColumnView(input: {
	pane: CanvasMobilePane;
	libraryOpen: boolean;
	hasSelection: boolean;
	unresolvedWorkpiece: boolean;
	/** The directory resolved and this workspace is not in it. */
	workspaceMissing: boolean;
}): "work" | "agents" | "library" | "doc" | "missing" | null {
	if (input.workspaceMissing) return "library";
	if (input.pane === "work" || input.pane === "agents") return input.pane;
	if (input.libraryOpen) return "library";
	if (input.hasSelection) return "doc";
	if (input.unresolvedWorkpiece) return "missing";
	return null;
}

export function canvasArtifactPaneLabel(
	doc: CanvasWorkpieceSelection | null,
	outputKind: OsOutputKind | null | undefined,
) {
	if (!doc) return "Artifact";
	if (doc.type === "repository") return "Repository";
	return doc.type === "gadget"
		? "Automation"
		: outputWorkshopKindLabel(outputKind);
}

function WorkspaceBreadcrumbTitle({
	item,
	workspaceId,
	renaming,
	onRenameChange,
}: {
	item: WorkspaceMenuItem;
	workspaceId: string;
	renaming: boolean;
	onRenameChange: (renaming: boolean) => void;
}) {
	return renaming ? (
		<WorkspaceItemRenameInput
			item={item}
			workspaceId={workspaceId}
			onFinish={() => onRenameChange(false)}
		/>
	) : (
		<span
			className="block max-w-full truncate"
			title={item.title}
			tabIndex={0}
			onDoubleClick={() => onRenameChange(true)}
		>
			{item.title}
		</span>
	);
}

function archiveMatchesDoc(
	item: { gadgetId?: string; outputId?: string },
	doc: CanvasWorkpieceSelection,
) {
	return doc.type === "gadget"
		? doc.id === item.gadgetId
		: doc.type === "output" &&
				(doc.id === item.outputId ||
					(item.outputId === undefined &&
						doc.linkedGadgetId === item.gadgetId));
}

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

	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const touchWorkspace = useMutation({
		mutationFn: (workspaceId: string) =>
			osApi.osWorkspaces.workspacePreferences.touch({ workspaceId }),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspacePreferences(),
			}),
	});
	const selectedWorkspace = workspaces.data?.items.find(
		(workspace) => workspace.id === requestedWorkspaceId,
	);
	const workspaceId = selectedWorkspace?.id ?? null;
	const operationalContext = useOsOperationalContext();
	const authority = operationalContext.data?.authority;
	const canReviewRepository =
		workspaceId !== null &&
		(authority?.role === "owner" || authority?.role === "admin") &&
		authority.permissions.includes("secrets:manage");
	const repositoryWorkIds = new Set(
		openedDocs.filter((doc) => doc.type === "repository").map((doc) => doc.id),
	);
	const repositoryWork = useQueries({
		queries: canReviewRepository
			? [...repositoryWorkIds].map(workItemDetailQueryOptions)
			: [],
	});
	const repositoryTitles = new Map<string, string>();
	for (const query of repositoryWork) {
		if (query.isSuccess) {
			const work = query.data.workItem;
			if (work.provenance?.workspaceId === workspaceId) {
				repositoryTitles.set(work.id, work.title);
			}
		}
	}
	const canAttachEditor = canEditOutputs(
		operationalContext.data?.authority.permissions,
	);
	const workspaceRole = useWorkspaceRole(workspaceId);
	const chatViewOnly = workspaceRole === "use";
	const canAuthorWorkspace = canAttachEditor && workspaceRole === "build";
	useLiveWorkspace(
		workspaceId,
		selectedDoc?.type === "repository" ? null : selectedDoc,
	);
	useWorkspaceWebMcpTools(
		workspaceId,
		selectedDoc?.type === "repository" ? null : selectedDoc,
	);
	useAppEditTools(workspaceId, activeConversationId);

	const recordWorkspaceVisit = (nextWorkspaceId: string) => {
		if (visitedWorkspaceRef.current === nextWorkspaceId) return;
		visitedWorkspaceRef.current = nextWorkspaceId;
		touchWorkspace.mutate(nextWorkspaceId);
	};

	const selectWorkspace = (nextWorkspaceId?: string) => {
		selectionRequestRef.current += 1;
		cancelPendingClose();
		setTransitionEnabled(false);
		setSelectedDoc(null);
		setMissingWorkpiece(null);
		updateOpenedDocs(() => []);
		setWorkpieceMode("workpiece");
		setFocusMode(false);
		setResourceRailOpen(false);
		setMobilePane("chat");
		if (nextWorkspaceId) recordWorkspaceVisit(nextWorkspaceId);
		if (!nextWorkspaceId) {
			void navigate({ to: "/workspaces" });
			return;
		}
		void navigate({
			to: "/workspace/$workspaceId",
			params: { workspaceId: nextWorkspaceId },
			search: {},
		});
	};

	// An explicit workspace route is authoritative. Do not replace it with the
	// directory or another workspace while a just-created workspace catches up
	// with a stale directory response.
	useEffect(() => {
		if (!workspaces.data) return;
		if (workspaceId === requestedWorkspaceId) return;
		if (!workspaceId) return;
		void navigate({
			to: "/workspace/$workspaceId",
			params: { workspaceId },
			search: {},
			replace: true,
		});
	}, [navigate, requestedWorkspaceId, workspaceId, workspaces.data]);

	useEffect(() => {
		if (workspaceId) recordWorkspaceVisit(workspaceId);
	}, [workspaceId]);

	// Archive can come from another session that shares no chat stream.
	const itemListRefresh = openedDocs.some((doc) => doc.type !== "repository")
		? 30_000
		: false;
	const gadgetPage = useQuery({
		...canvasGadgetsQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
		refetchInterval: itemListRefresh,
	});
	const appNavigation = useQueries({
		queries:
			(gadgetPage.data?.items.length ?? 0) > 0
				? gadgetPage.data!.items.map((app) => ({
						...canvasGadgetDetailQueryOptions(workspaceId ?? "", app.id),
						enabled:
							workspaceId !== null &&
							!requestedDoc &&
							requestedPane === undefined,
					}))
				: [],
	});
	const preferredAppId = appNavigation.find(
		(app) => app.data?.currentRevision?.manifest.navigation?.workspaceDefault,
	)?.data?.gadget.id;
	const appNavigationPending = appNavigation.some(
		(app) => app.isPending && app.fetchStatus !== "idle",
	);
	const outputPage = useQuery({
		...canvasOutputsQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
		refetchInterval: itemListRefresh,
	});
	const outputLibrary = useQuery({
		...canvasOutputLibraryQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
	});
	const resources = useQuery({
		...workspaceResourcesQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
	});
	const tabDetails = useWorkspaceTabDetails({
		workspaceId,
		docs: [
			...requestedDocs,
			...openedDocs,
			...(requestedDoc ? [requestedDoc] : []),
		],
		gadgetPage: gadgetPage.data,
		outputPage: outputPage.data,
		resources: resources.data?.items ?? [],
		refetchInterval: itemListRefresh,
	});
	const gadgets = { ...gadgetPage, data: tabDetails.gadgets };
	const outputs = { ...outputPage, data: tabDetails.outputs };
	const tabDetailsPending = tabDetails.pending;
	const documentsLoaded =
		gadgets.data !== undefined && outputs.data !== undefined;
	/*
	 * Doc, Sheet and Slides are edited only in their workspace gadget. Every
	 * way of opening an output (a URL, Resources, chat, the outputs panel)
	 * resolves through this map; an output without an editor opens read-only.
	 */
	const uploadedFiles = useMemo(
		() =>
			workspaceUploadedFiles(
				resources.data?.items ?? [],
				outputLibrary.data?.items,
			),
		[outputLibrary.data?.items, resources.data?.items],
	);
	const mediaFiles = useMemo(
		() => workspaceMediaFiles(uploadedFiles),
		[uploadedFiles],
	);
	const linkedOutputEditors = useMemo(
		() =>
			workspaceOutputEditors(
				resources.data?.items ?? [],
				gadgets.data?.items ?? [],
			),
		[gadgets.data?.items, resources.data?.items],
	);
	const outputEditors = useMemo(() => {
		const editors = new Map(linkedOutputEditors);
		for (const id of mediaFiles.keys()) editors.delete(id);
		return editors;
	}, [linkedOutputEditors, mediaFiles]);
	const outputEditorsReady =
		gadgets.data !== undefined &&
		(resources.data !== undefined || resources.isError) &&
		(outputLibrary.data !== undefined || outputLibrary.isError);
	const selectedAppId =
		selectedDoc?.type === "gadget"
			? selectedDoc.id
			: selectedDoc?.type === "output"
				? selectedDoc.linkedGadgetId
				: undefined;
	const appTitlesPending = resources.isPending || outputs.isPending;
	const namedApps = useMemo(
		() =>
			appTitlesPending
				? []
				: workspaceAppTitles(
						gadgets.data?.items ?? [],
						outputs.data?.items ?? [],
						linkedOutputEditors,
					),
		[
			appTitlesPending,
			gadgets.data?.items,
			outputs.data?.items,
			linkedOutputEditors,
		],
	);
	const selectedApp = namedApps.find((gadget) => gadget.id === selectedAppId);
	const openingEditorId =
		selectedDoc?.type === "output"
			? outputEditors.get(selectedDoc.id)
			: selectedAppId;
	const openingOutputId = [...outputEditors].find(
		([, editor]) => editor === openingEditorId,
	)?.[0];
	const openingRevisionId = gadgets.data?.items.find(
		(item) => item.id === openingEditorId,
	)?.currentRevisionId;
	useEffect(() => {
		if (
			!workspaceId ||
			!openingEditorId ||
			!openingOutputId ||
			!openingRevisionId
		)
			return;
		// Deep links and file-list selections both load data while the panel loads.
		const file = outputDetailQueryOptions(openingOutputId);
		if (!queryClient.getQueryData(file.queryKey))
			void queryClient.prefetchQuery(file);
		void queryClient.prefetchQuery(
			appRuntimeCodeQueryOptions(
				workspaceId,
				openingEditorId,
				openingRevisionId,
			),
		);
		void queryClient.prefetchQuery(
			workspaceOpenQueryOptions(workspaceId, openingEditorId),
		);
	}, [
		queryClient,
		workspaceId,
		openingEditorId,
		openingOutputId,
		openingRevisionId,
	]);
	const documentCount =
		(gadgets.data?.items.length ?? 0) + (outputs.data?.items.length ?? 0);
	// Arms AFTER the first paint of whatever the lists resolved to: a populated
	// workspace paints its split instantly, and a document-less one paints
	// chat-only instantly and then animates the stage in when the first
	// document arrives.
	useEffect(() => {
		if (documentsLoaded) setTransitionEnabled(true);
	}, [documentsLoaded]);
	// A runtime app's open drafts add a Drafts view to the switcher.
	const selectedGadgetDetail = useQuery({
		...canvasGadgetDetailQueryOptions(workspaceId ?? "", selectedAppId ?? ""),
		enabled: workspaceId !== null && selectedDoc?.type === "gadget",
	});
	const selectedIsRuntimeApp =
		selectedDoc?.type === "gadget" &&
		isAppRuntimeManifest(
			selectedGadgetDetail.data?.currentRevision?.manifest ?? null,
		);
	const selectedAppDrafts = useAppDrafts(
		workspaceId ?? "",
		selectedAppId ?? "",
		workspaceId !== null && selectedIsRuntimeApp,
	);
	const selectedDraftCount = selectedIsRuntimeApp
		? selectedAppDrafts.length
		: 0;
	// The Data tab, shown to an app's owner and builders: records it keeps
	// through its declared state and, for a runtime app, what its server.js
	// keeps with ctx.storage.kv. This is the same open read the app view makes.
	const selectedSavesAppState =
		selectedDoc?.type === "gadget" &&
		(selectedGadgetDetail.data?.currentRevision?.manifest.capabilities.some(
			(capability) =>
				capability === GADGET_STATE_READ || capability === GADGET_STATE_WRITE,
		) ??
			false);
	const selectedAppOpen = useQuery({
		...workspaceOpenQueryOptions(workspaceId ?? "", selectedAppId ?? ""),
		enabled:
			workspaceId !== null && (selectedSavesAppState || selectedIsRuntimeApp),
	});
	const selectedAppDataVisible =
		(selectedSavesAppState || selectedIsRuntimeApp) &&
		(selectedAppOpen.data?.isOwner === true ||
			selectedAppOpen.data?.role === "build");
	const selectedMediaKind =
		selectedDoc?.type === "output" ? mediaFiles.get(selectedDoc.id) : undefined;
	const selectedOutputKind =
		selectedDoc?.type === "output"
			? (outputs.data?.items.find((output) => output.id === selectedDoc.id)
					?.kind ??
				outputLibrary.data?.items.find(
					(item) => item.output.id === selectedDoc.id,
				)?.output.kind)
			: null;
	const selectedOutput =
		selectedDoc?.type === "output"
			? (outputs.data?.items.find((output) => output.id === selectedDoc.id) ??
				outputLibrary.data?.items.find(
					(item) => item.output.id === selectedDoc.id,
				)?.output)
			: null;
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

	// Remember the file/editor pairing before either live list removes it.
	const knownWorkpieces = useRef(new Map<string, WorkspaceArchiveTarget>());
	const knownWorkspace = useRef(workspaceId);
	const searchBeingReplaced = useRef<CanvasSearch | null>(null);
	const removeUnavailableDocs = (
		matches: (doc: CanvasWorkpieceSelection) => boolean,
	) => {
		if (workspaceId) {
			setClosedTabs((history) => {
				const tabs = history.get(workspaceId);
				const remaining = tabs?.filter((doc) => !matches(doc));
				return tabs && remaining && remaining.length !== tabs.length
					? new Map(history).set(workspaceId, remaining)
					: history;
			});
		}
		const current = openedDocsRef.current;
		const remaining = current.filter((doc) => !matches(doc));
		const requestedGone = requestedDoc !== null && matches(requestedDoc);
		if (!requestedGone && remaining.length === current.length) return false;
		openedDocsRef.current = remaining;
		setOpenedDocs(remaining);
		const selectedGone = selectedDoc !== null && matches(selectedDoc);
		if (!requestedGone && !selectedGone) {
			writeCanvasSearch(
				{ ...canvasSearch, workpieces: canvasDocsSearchValue(remaining) },
				true,
			);
			return true;
		}
		searchBeingReplaced.current = canvasSearch;
		const closing = new Set(current.filter(matches).map(canvasDocKey));
		if (requestedGone) closing.add(canvasDocKey(requestedDoc));
		const previous = selectedDoc ?? requestedDoc;
		const next = nextCanvasDocAfterClose(
			current,
			closing,
			previous ? canvasDocKey(previous) : null,
		);
		selectionRequestRef.current += 1;
		cancelPendingClose();
		setSelectedDoc(next);
		setMissingWorkpiece(null);
		setWorkpieceMode("workpiece");
		setFocusMode(false);
		setResourceRailOpen(false);
		setMobilePane(next ? "workpiece" : "chat");
		if (!next) primaryWorkpieceWorkspaceRef.current = workspaceId;
		writeCanvasSearch(
			next
				? {
						workpiece: canvasDocKey(next),
						workpieces: canvasDocsSearchValue(remaining),
						pane: "workpiece",
					}
				: { pane: "chat" },
			true,
		);
		return true;
	};
	const onLocalArchive = useEffectEvent((items: WorkspaceArchiveTarget[]) => {
		const archived = items
			.filter((item) => item.workspaceId === workspaceId)
			.map((item) => ({
				...item,
				gadgetId:
					item.gadgetId ??
					(item.outputId ? linkedOutputEditors.get(item.outputId) : undefined),
			}));
		removeUnavailableDocs((doc) =>
			archived.some(
				(item) =>
					archiveMatchesDoc(item, doc) ||
					(doc.type === "gadget" &&
						item.outputId !== undefined &&
						knownWorkpieces.current.get(canvasDocKey(doc))?.outputId ===
							item.outputId),
			),
		);
	});
	useEffect(() => {
		const handleArchive = (event: Event) =>
			onLocalArchive((event as CustomEvent<WorkspaceArchiveTarget[]>).detail);
		window.addEventListener(WORKSPACE_ITEM_ARCHIVED, handleArchive);
		return () =>
			window.removeEventListener(WORKSPACE_ITEM_ARCHIVED, handleArchive);
	}, []);

	const reconcileUnavailableDocs = useEffectEvent(() => {
		if (knownWorkspace.current !== workspaceId) {
			knownWorkspace.current = workspaceId;
			knownWorkpieces.current.clear();
		}
		if (!workspaceId) return false;
		const gone = new Map<string, WorkspaceArchiveTarget>();
		const known = knownWorkpieces.current;
		for (const doc of [
			...openedDocsRef.current,
			...(closedTabs.get(workspaceId) ?? []),
			...(requestedDoc ? [requestedDoc] : []),
		]) {
			if (doc.type === "repository") continue;
			const key = canvasDocKey(doc);
			const previous = known.get(key);
			const outputId =
				doc.type === "output"
					? doc.id
					: ([...linkedOutputEditors].find(
							([, editorId]) => editorId === doc.id,
						)?.[0] ?? previous?.outputId);
			const output = outputs.data?.items.find((item) => item.id === outputId);
			const gadget =
				doc.type === "gadget"
					? gadgets.data?.items.find((item) => item.id === doc.id)
					: undefined;
			const outputGone =
				outputId !== undefined &&
				(output?.status === "archived" ||
					(!output && outputs.data && !outputs.data.truncated));
			const gadgetGone =
				gadget?.status === "archived" ||
				(doc.type === "gadget" &&
					!gadget &&
					gadgets.data &&
					!gadgets.data.truncated);
			if (previous && (outputGone || gadgetGone)) {
				gone.set(previous.outputId ?? previous.gadgetId, previous);
			} else if (
				output?.status === "active" &&
				(doc.type === "output" || gadget)
			) {
				known.set(key, {
					workspaceId,
					title: output.title,
					outputId: output.id,
					gadgetId: linkedOutputEditors.get(output.id) ?? previous?.gadgetId,
				});
			} else if (gadget && !previous?.outputId) {
				known.set(key, {
					workspaceId,
					title: gadget.name,
					gadgetId: gadget.id,
				});
			}
		}
		const unavailable = [...gone.values()];
		if (
			!unavailable.length ||
			!removeUnavailableDocs((doc) =>
				unavailable.some((item) => archiveMatchesDoc(item, doc)),
			)
		)
			return false;
		for (const item of unavailable)
			void reportUnavailableWorkspaceItem(
				queryClient,
				item,
				canAuthorWorkspace,
			);
		return true;
	});

	// URL search is the durable selection contract. Local state mirrors it so a
	// click feels immediate, while this effect replays refresh and history
	// changes and removes stale/deleted resource ids once their bounded list has
	// resolved.
	useEffect(() => {
		if (
			knownWorkspace.current === workspaceId &&
			searchBeingReplaced.current === canvasSearch
		)
			return;
		searchBeingReplaced.current = null;
		if (reconcileUnavailableDocs()) return;
		if (!requestedDoc) {
			const pane = requestedPane ?? "chat";
			paneRequestKeyRef.current = null;
			setSelectedDoc(null);
			setWorkpieceMode("workpiece");
			setFocusMode(false);
			setMobilePane(pane);
			setResourceRailOpen(pane === "resources");
			if (requestedView || requestedFocus) {
				writeCanvasSearch(
					{
						pane: requestedPane,
					},
					true,
				);
			}
			return;
		}

		if (tabDetailsPending) return;
		const toEditor = (
			doc: CanvasWorkpieceSelection,
		): CanvasWorkpieceSelection => {
			const gadgetId =
				doc.type === "output" ? outputEditors.get(doc.id) : undefined;
			return gadgetId ? { type: "gadget", id: gadgetId } : doc;
		};
		if (
			requestedDoc.type === "output" ||
			requestedDocs.some((doc) => doc.type === "output")
		) {
			// An output link names the file; its gadget is where it opens.
			if (!outputEditorsReady) return;
			const selected = toEditor(requestedDoc);
			if (
				canvasDocKey(selected) !== canvasDocKey(requestedDoc) ||
				requestedDocs.some(
					(doc) => canvasDocKey(toEditor(doc)) !== canvasDocKey(doc),
				)
			) {
				writeCanvasSearch(
					{
						...canvasSearch,
						workpiece: canvasDocKey(selected),
						workpieces: canvasDocsSearchValue(requestedDocs.map(toEditor)),
					},
					true,
				);
				return;
			}
		}

		const candidates =
			requestedDoc.type === "gadget"
				? gadgets.data?.items
				: outputs.data?.items;
		if (requestedDoc.type !== "repository" && !candidates) return;
		if (
			requestedDoc.type !== "repository" &&
			!candidates?.some(
				(candidate) =>
					candidate.id === requestedDoc.id && candidate.status !== "archived",
			)
		) {
			// Drop the unresolvable param so the URL stays canonical and no
			// downstream query is issued for it, but land on the workbench and
			// keep the request itself so the stage can explain what was missing
			// instead of impersonating an untouched workspace.
			const pane = requestedPane === "resources" ? "resources" : "workpiece";
			if (workspaceId) setMissingWorkpiece({ workspaceId, doc: requestedDoc });
			setSelectedDoc(null);
			updateOpenedDocs(() => []);
			setWorkpieceMode("workpiece");
			setFocusMode(false);
			setMobilePane(pane);
			setResourceRailOpen(pane === "resources");
			writeCanvasSearch({ pane }, true);
			return;
		}

		const resolvedDoc =
			openedDocsRef.current.find(
				(candidate) => canvasDocKey(candidate) === canvasDocKey(requestedDoc),
			) ?? requestedDoc;
		const requestedMode = requestedView ?? "workpiece";
		const mode = canvasModeIsValidForDoc(requestedMode, resolvedDoc)
			? requestedMode
			: "workpiece";
		const pane = requestedFocus ? "workpiece" : (requestedPane ?? "workpiece");

		if (paneRequestKeyRef.current !== canvasDocKey(resolvedDoc)) {
			paneRequestKeyRef.current = canvasDocKey(resolvedDoc);
			openStagePane();
		}
		setMissingWorkpiece(null);
		setSelectedDoc(resolvedDoc);
		/*
		 * Replay the URL's whole tab set, not only the selection. Per-element
		 * validation lets one stale id drop out without discarding the other
		 * tabs in a shared link. User-opened tabs that are
		 * not in the URL survive after it.
		 */
		const urlDocs = requestedDocs.filter((doc) => {
			if (doc.type === "repository") return true;
			const list =
				doc.type === "gadget" ? gadgets.data?.items : outputs.data?.items;
			return (
				!list ||
				list.some(
					(candidate) =>
						candidate.id === doc.id && candidate.status !== "archived",
				)
			);
		});
		updateOpenedDocs((current) => {
			const next: CanvasWorkpieceSelection[] = [];
			const push = (doc: CanvasWorkpieceSelection) => {
				if (
					!next.some(
						(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
					)
				) {
					next.push(doc);
				}
			};
			for (const doc of urlDocs) {
				push(
					current.find(
						(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
					) ?? doc,
				);
			}
			push(resolvedDoc);
			for (const doc of current) push(toEditor(doc));
			return next.length === current.length &&
				next.every(
					(doc, at) => canvasDocKey(doc) === canvasDocKey(current[at]!),
				)
				? current
				: next;
		});
		setWorkpieceMode(mode);
		setFocusMode(requestedFocus === true);
		setMobilePane(pane);
		setResourceRailOpen(pane === "resources" && !requestedFocus);

		if (mode !== requestedMode || (requestedFocus && requestedPane !== pane)) {
			writeCanvasSearch(
				{
					...canvasSearch,
					view: mode === "workpiece" ? undefined : mode,
					pane,
				},
				true,
			);
		}
	}, [
		canvasSearch,
		gadgets.data,
		linkedOutputEditors,
		openStagePane,
		outputEditors,
		outputEditorsReady,
		outputs.data,
		requestedDoc,
		requestedDocs,
		requestedFocus,
		requestedPane,
		requestedView,
		tabDetailsPending,
		updateOpenedDocs,
		workspaceId,
		writeCanvasSearch,
	]);

	// A phone shows one tab at a time, so it remembers which one per workspace:
	// every tab the URL names is saved, and a bare workspace URL reopens it.
	useEffect(() => {
		if (!narrow || workspaceId === null) return;
		if (requestedPane !== undefined) {
			persistCanvasPhonePane(window.localStorage, workspaceId, requestedPane);
			return;
		}
		if (requestedDoc) return;
		// Chat is where a bare URL already lands once nothing opens by itself
		// (see the next effect), so only Files needs writing.
		if (restoreCanvasPhonePane(window.localStorage, workspaceId) !== "files") {
			return;
		}
		setMobilePane("files");
		setResourceRailOpen(false);
		writeCanvasSearch({ pane: "files" }, true);
	}, [narrow, requestedDoc, requestedPane, workspaceId, writeCanvasSearch]);

	// A bare Workspace URL is a first-open request, not an instruction to leave
	// a populated project blank. This deliberately follows the URL reconciliation
	// effect above so its local selection is not cleared in the same commit.
	// Keep every explicit URL pane intact, but once both bounded lists resolve,
	// open the app marked as the workspace default; without one the chat keeps
	// the room. The ref prevents reopening an item a user deliberately closed.
	useEffect(() => {
		if (
			requestedDoc ||
			requestedPane !== undefined ||
			workspaceId === null ||
			!gadgets.data ||
			!outputs.data ||
			appNavigationPending ||
			primaryWorkpieceWorkspaceRef.current === workspaceId
		) {
			return;
		}
		// A phone that last had Chat or Files open goes back there (the effect
		// above this one writes it to the URL) instead of opening an item.
		if (narrow) {
			const remembered = restoreCanvasPhonePane(
				window.localStorage,
				workspaceId,
			);
			if (remembered === "chat" || remembered === "files") return;
		}
		// An empty workspace keeps its chat-first layout until something arrives.
		if (!gadgets.data.items.length && !outputs.data.items.length) return;
		const primary = primaryCanvasDoc(gadgets.data.items, preferredAppId);
		primaryWorkpieceWorkspaceRef.current = workspaceId;
		if (!primary) return;
		selectionRequestRef.current += 1;
		noteUnaskedSelection(canvasDocKey(primary));
		setSelectedDoc(primary);
		updateOpenedDocs(() => [primary]);
		setWorkpieceMode("workpiece");
		setFocusMode(false);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		writeCanvasSearch(
			{ workpiece: canvasDocKey(primary), pane: "workpiece" },
			true,
		);
		if (primary.type !== "gadget") return;
		// An app whose entry is one of this workspace's outputs opens in that
		// output's editor, exactly as clicking it in Resources does.
		const request = selectionRequestRef.current;
		const outputItems = outputs.data.items;
		const stillWanted = () =>
			mountedRef.current && selectionRequestRef.current === request;
		void fetchGadgetDetail(queryClient, workspaceId, primary.id, stillWanted)
			.then((detail) => {
				if (!stillWanted()) return;
				const linkedOutputId = linkedOutputIdFromManifest(
					detail.currentRevision?.manifest,
				);
				const linked = outputItems.find(
					(output) => output.id === linkedOutputId,
				);
				if (!linked) return;
				const editorId = outputEditors.get(linked.id);
				if (editorId === primary.id) return;
				const doc: CanvasWorkpieceSelection = editorId
					? { type: "gadget", id: editorId }
					: { type: "output", id: linked.id, linkedGadgetId: primary.id };
				noteUnaskedSelection(canvasDocKey(doc));
				setSelectedDoc(doc);
				updateOpenedDocs(() => [doc]);
				writeCanvasSearch(
					{ workpiece: canvasDocKey(doc), pane: "workpiece" },
					true,
				);
			})
			.catch(() => {
				// The app's own view stays open; its detail query surfaces the failure.
			});
	}, [
		appNavigationPending,
		preferredAppId,
		gadgets.data,
		narrow,
		noteUnaskedSelection,
		outputEditors,
		outputs.data,
		queryClient,
		requestedDoc,
		requestedPane,
		updateOpenedDocs,
		workspaceId,
		writeCanvasSearch,
	]);

	/** The `workpieces` value for a tab list -- single tabs travel as `workpiece` alone. */
	const openedDocsSearch = (docs: readonly CanvasWorkpieceSelection[]) =>
		canvasDocsSearchValue(docs);

	const openCanvasDoc = (
		doc: CanvasWorkpieceSelection,
		mode: CanvasWorkpieceMode = "workpiece",
	) => {
		setNewEditorId(null);
		if (pendingCloseRef.current?.key === canvasDocKey(doc))
			cancelPendingClose();
		paneRequestKeyRef.current = canvasDocKey(doc);
		openStagePane();
		setEnteringKey(
			openedDocsRef.current.some(
				(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
			)
				? null
				: canvasDocKey(doc),
		);
		setMissingWorkpiece(null);
		setSelectedDoc(doc);
		setWorkpieceMode(mode);
		updateOpenedDocs((current) =>
			current.some((candidate) => canvasDocKey(candidate) === canvasDocKey(doc))
				? current
				: [...current, doc],
		);
		setResourceRailOpen(false);
		setMobilePane("workpiece");
		setFocusMode(false);
		const alreadyOpen = openedDocsRef.current.some(
			(candidate) => canvasDocKey(candidate) === canvasDocKey(doc),
		);
		writeCanvasSearch({
			workpiece: canvasDocKey(doc),
			view: mode === "workpiece" ? undefined : mode,
			workpieces: openedDocsSearch(
				alreadyOpen ? openedDocsRef.current : [...openedDocsRef.current, doc],
			),
			pane: "workpiece",
		});
	};

	const selectGadget = async (gadgetId: string) => {
		closeStagedPreview?.();
		if (workspaceId === null) return;
		const request = ++selectionRequestRef.current;
		openCanvasDoc({ type: "gadget", id: gadgetId });
		const stillWanted = () =>
			mountedRef.current && selectionRequestRef.current === request;
		try {
			const [detail, outputList] = await Promise.all([
				fetchGadgetDetail(queryClient, workspaceId, gadgetId, stillWanted),
				queryClient.fetchQuery(canvasOutputsQueryOptions(workspaceId)),
			]);
			if (!stillWanted()) return;
			const linkedOutputId = linkedOutputIdFromManifest(
				detail.currentRevision?.manifest,
			);
			const linkedOutput = outputList.items.find(
				(output) => output.id === linkedOutputId,
			);
			const editorId = linkedOutput && outputEditors.get(linkedOutput.id);
			if (linkedOutput && editorId !== gadgetId) {
				openCanvasDoc(
					editorId
						? { type: "gadget", id: editorId }
						: { type: "output", id: linkedOutput.id, linkedGadgetId: gadgetId },
				);
			}
		} catch {
			// The generic Gadget manifest editor remains the safe fallback; its
			// detail query will surface the original failure in the stage.
		}
	};

	const selectOutput = (outputId: string) => {
		closeStagedPreview?.();
		const gadgetId = outputEditors.get(outputId);
		if (gadgetId) {
			void selectGadget(gadgetId);
			return;
		}
		selectionRequestRef.current += 1;
		openCanvasDoc({ type: "output", id: outputId });
	};

	/**
	 * Open an output named in this Workspace's chat in the editor pane, as a
	 * new tab beside the ones already open. A just-created output may not be
	 * in the cached list yet, and the URL reconciliation drops a workpiece the
	 * list does not hold, so an unknown id refreshes the list first. An output
	 * of another Workspace keeps the standalone page when it was clicked
	 * (`leaveIfElsewhere`) and is otherwise ignored.
	 */
	const openChatOutput = async (
		outputId: string,
		leaveIfElsewhere: boolean,
	) => {
		if (workspaceId === null) return;
		const listed = (items: readonly { id: string }[] | undefined) =>
			items?.some((output) => output.id === outputId) ?? false;
		let found = listed(outputs.data?.items);
		if (!found) {
			const fresh = await queryClient
				.fetchQuery({ ...canvasOutputsQueryOptions(workspaceId), staleTime: 0 })
				.catch(() => null);
			found = listed(fresh?.items);
		}
		if (found) {
			selectOutput(outputId);
		} else if (leaveIfElsewhere) {
			void navigate({ to: "/outputs/$outputId", params: { outputId } });
		}
	};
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
	const unread = useWorkspaceUnread(workspaceId ?? "", {
		enabled: workspaceId !== null,
		signal: `${chatAt}:${peerChatAt}`,
		viewing: {
			conversationId:
				chatHidden || conversationListOpen ? null : activeConversationId,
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

	const closeStagePane = (closedOn: string) => {
		setTransitionEnabled(true);
		setStagePaneOpen(false);
		persistCanvasStageClosed(
			window.localStorage,
			requestedWorkspaceId,
			closedOn,
		);
	};
	/**
	 * The Close button and Esc: the chat takes the room and the tabs stay as
	 * they are. The Overview, Work and Agents step aside for the open item, so
	 * opening the panel again shows that item. A phone goes back to its list.
	 */
	const closeStage = () => {
		if (closeStagedPreview) {
			closeStagedPreview();
			return;
		}
		if (narrow) {
			showPane("files");
			return;
		}
		if (
			canvasView === "library" ||
			canvasView === "work" ||
			canvasView === "agents"
		) {
			setResourceRailOpen(false);
			setMobilePane(selectedDoc ? "workpiece" : "chat");
			writeCanvasSearch({
				...canvasSearch,
				pane: selectedDoc ? "workpiece" : undefined,
			});
		}
		if (selectedDoc) closeStagePane(canvasDocKey(selectedDoc));
		setChatFocusRequest((request) => request + 1);
	};
	const closeStageRef = useRef(closeStage);
	useEffect(() => {
		closeStageRef.current = closeStage;
	});
	// Esc closes the side panel on a wide screen, unless a field, an editor or
	// an open menu or dialog is what the key is for. Focus has its own Esc.
	const escClosesPanel = stageOpen && !narrow && !focusMode && !paletteOpen;
	useEffect(() => {
		if (!escClosesPanel) return;
		const closeOnEscape = (event: KeyboardEvent) => {
			if (shouldIgnoreEscapeShortcut(event)) return;
			closeStageRef.current();
		};
		window.addEventListener("keydown", closeOnEscape);
		return () => window.removeEventListener("keydown", closeOnEscape);
	}, [escClosesPanel]);

	const closeCanvasDoc = (closingKey: string) => {
		if (pendingCloseRef.current?.key === closingKey) return;
		const lastTab =
			openedDocsRef.current.length === 1 &&
			canvasDocKey(openedDocsRef.current[0]!) === closingKey;
		if (lastTab && stageOpen && !narrow && !focusMode) {
			// The pane closes around the item, and the tab goes once it is out of
			// sight, so nothing else swaps in on the way.
			cancelPendingClose();
			const animated = transitionEnabled && !canvasMotionReduced();
			closeStagePane("");
			setChatFocusRequest((request) => request + 1);
			if (animated) {
				pendingCloseRef.current = {
					key: closingKey,
					timer: setTimeout(() => {
						pendingCloseRef.current = null;
						if (
							openedDocsRef.current.some(
								(doc) => canvasDocKey(doc) === closingKey,
							)
						) {
							removeCanvasDocRef.current(closingKey);
						}
					}, CANVAS_STAGE_CLOSE_SETTLE_MS),
				};
				return;
			}
		}
		removeCanvasDoc(closingKey);
	};
	const removeCanvasDocs = (closing: ReadonlySet<string>, keepKey?: string) => {
		const current = openedDocsRef.current;
		const remaining = current.filter((doc) => !closing.has(canvasDocKey(doc)));
		const removed = current.filter((doc) => closing.has(canvasDocKey(doc)));
		if (removed.length === 0) return;
		cancelPendingClose();
		const selectedKey = selectedDoc ? canvasDocKey(selectedDoc) : null;
		const nextSelected = keepKey
			? (remaining.find((doc) => canvasDocKey(doc) === keepKey) ?? null)
			: (nextCanvasDocAfterClose(current, closing, selectedKey) ??
				remaining[0] ??
				null);
		if (workspaceId) {
			const active = removed.findIndex(
				(doc) => canvasDocKey(doc) === selectedKey,
			);
			if (active >= 0) removed.push(...removed.splice(active, 1));
			setClosedTabs((history) =>
				new Map(history).set(
					workspaceId,
					[
						...(history.get(workspaceId) ?? []).filter(
							(doc) => !closing.has(canvasDocKey(doc)),
						),
						...removed,
					].slice(-20),
				),
			);
		}
		openedDocsRef.current = remaining;
		setOpenedDocs(remaining);
		if (
			(nextSelected && canvasDocKey(nextSelected) === selectedKey) ||
			(!keepKey && !selectedKey && remaining.length > 0)
		) {
			writeCanvasSearch({
				...canvasSearch,
				workpieces: openedDocsSearch(remaining),
			});
			return;
		}
		selectionRequestRef.current += 1;
		setSelectedDoc(nextSelected);
		setWorkpieceMode("workpiece");
		if (nextSelected === null) {
			// Closing every tab is a choice; the first-open default stays away.
			primaryWorkpieceWorkspaceRef.current = workspaceId;
			setResourceRailOpen(false);
			setMobilePane("chat");
			setFocusMode(false);
			writeCanvasSearch({});
		} else {
			setMobilePane("workpiece");
			setResourceRailOpen(false);
			setFocusMode(false);
			writeCanvasSearch({
				workpiece: canvasDocKey(nextSelected),
				workpieces: openedDocsSearch(remaining),
				pane: "workpiece",
			});
		}
	};
	const removeCanvasDoc = (key: string) => removeCanvasDocs(new Set([key]));

	const removeCanvasDocRef = useRef(removeCanvasDoc);
	useEffect(() => {
		removeCanvasDocRef.current = removeCanvasDoc;
	});

	const closeOtherCanvasDocs = (keepKey: string) => {
		removeCanvasDocs(
			new Set(
				openedDocsRef.current
					.map(canvasDocKey)
					.filter((key) => key !== keepKey),
			),
			keepKey,
		);
	};
	const closeCanvasDocsToRight = (key: string) => {
		const keys = openedDocsRef.current.map(canvasDocKey);
		const index = keys.indexOf(key);
		if (index >= 0) removeCanvasDocs(new Set(keys.slice(index + 1)));
	};
	const closeAllCanvasDocs = () => {
		const keys = openedDocsRef.current.map(canvasDocKey);
		if (keys.length === 1) closeCanvasDoc(keys[0]!);
		else removeCanvasDocs(new Set(keys));
	};
	const selectCanvasTab = (doc: CanvasWorkpieceSelection) => {
		closeStagedPreview?.();
		selectionRequestRef.current += 1;
		openCanvasDoc(doc);
	};
	const selectAdjacentCanvasTab = (direction: -1 | 1) => {
		const tabs = openedDocsRef.current;
		if (tabs.length < 2) return;
		const key = selectedDoc ? canvasDocKey(selectedDoc) : null;
		const index = tabs.findIndex((doc) => canvasDocKey(doc) === key);
		const next =
			index < 0
				? direction === 1
					? 0
					: tabs.length - 1
				: (index + direction + tabs.length) % tabs.length;
		selectCanvasTab(tabs[next]!);
	};
	const selectCanvasTabAt = (index: number) => {
		const doc = openedDocsRef.current[index];
		if (doc) selectCanvasTab(doc);
	};
	const reopenCandidate = workspaceId
		? closedTabs
				.get(workspaceId)
				?.findLast(
					(doc) =>
						!openedDocs.some(
							(open) => canvasDocKey(open) === canvasDocKey(doc),
						),
				)
		: undefined;
	const reopenCanvasTab = () => {
		const pending = pendingCloseRef.current;
		const closingTab =
			pending &&
			openedDocsRef.current.find((doc) => canvasDocKey(doc) === pending.key);
		if (closingTab) {
			selectCanvasTab(closingTab);
			return;
		}
		if (!workspaceId || !reopenCandidate) return;
		const key = canvasDocKey(reopenCandidate);
		setClosedTabs((history) =>
			new Map(history).set(
				workspaceId,
				(history.get(workspaceId) ?? []).filter(
					(doc) => canvasDocKey(doc) !== key,
				),
			),
		);
		selectCanvasTab(reopenCandidate);
	};
	const onWorkspaceShortcut = useEffectEvent((event: KeyboardEvent) => {
		if (
			!workspaceId ||
			paletteOpen ||
			event.defaultPrevented ||
			event.isComposing ||
			event.metaKey === event.ctrlKey
		)
			return;
		const key = event.key.toLowerCase();
		let run: (() => void) | undefined;
		if (
			!event.shiftKey &&
			(key === "b" || event.code === "KeyB") &&
			(event.altKey || !isTypingTarget(event.target))
		) {
			if (!event.altKey) run = () => togglePalettePane("files");
			else if (narrow || stageOpen) run = () => togglePalettePane("chat");
		} else if (!event.altKey && event.shiftKey) {
			if (key === "t" && (reopenCandidate || pendingCloseRef.current))
				run = reopenCanvasTab;
			if (openedDocs.length > 1) {
				if (event.code === "BracketLeft" || key === "[" || key === "{")
					run = () => selectAdjacentCanvasTab(-1);
				if (event.code === "BracketRight" || key === "]" || key === "}")
					run = () => selectAdjacentCanvasTab(1);
			}
		} else if (!event.altKey && !event.shiftKey) {
			if (key === "w" && selectedDoc)
				run = () => closeCanvasDoc(canvasDocKey(selectedDoc));
			if (/^[1-9]$/.test(key) && openedDocs[Number(key) - 1])
				run = () => selectCanvasTabAt(Number(key) - 1);
		}
		if (!run || hasOpenOverlay()) return;
		event.preventDefault();
		if (!event.repeat) run();
	});
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => onWorkspaceShortcut(event);
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);
	const moveCanvasDoc = (key: string, beforeKey: string) => {
		const current = openedDocsRef.current;
		const from = current.findIndex((doc) => canvasDocKey(doc) === key);
		const to = current.findIndex((doc) => canvasDocKey(doc) === beforeKey);
		if (from < 0 || to < 0 || from === to) return;
		const next = [...current];
		const [moved] = next.splice(from, 1);
		next.splice(to, 0, moved!);
		updateOpenedDocs(() => next);
		writeCanvasSearch({
			...canvasSearch,
			workpieces: openedDocsSearch(next),
		});
	};

	/*
	 * A file with no editor app yet opens straight in its editor for someone
	 * who may attach one: the editor is attached first and takes the file's
	 * tab. Everyone else, and a file whose editor could not be attached, gets
	 * the read-only view.
	 */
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
	const [readOnlyOutputs, setReadOnlyOutputs] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const attachingOutputsRef = useRef(new Set<string>());
	const opensInEditor =
		selectedDoc?.type === "output" &&
		!readOnlyOutputs.has(selectedDoc.id) &&
		!mediaFiles.has(selectedDoc.id) &&
		(operationalContext.isPending || canAttachEditor);
	const attachOutputId =
		opensInEditor &&
		canAttachEditor &&
		outputEditorsReady &&
		!outputEditors.has(selectedDoc.id)
			? selectedDoc.id
			: null;
	useEffect(() => {
		const attaching = attachingOutputsRef.current;
		if (!workspaceId || !attachOutputId || attaching.has(attachOutputId))
			return;
		const outputId = attachOutputId;
		attaching.add(outputId);
		void (async () => {
			const kind = outputEditorKind(
				await queryClient.fetchQuery(outputDetailQueryOptions(outputId)),
			);
			if (!kind) throw new Error("This file has no editor.");
			const gadgetId = await attachOutputEditor(
				queryClient,
				workspaceId,
				outputId,
				kind,
			);
			const outputKey = canvasDocKey({ type: "output", id: outputId });
			const editor: CanvasWorkpieceSelection = { type: "gadget", id: gadgetId };
			const tabs = openedDocsRef.current
				.map((doc) => (canvasDocKey(doc) === outputKey ? editor : doc))
				.filter(
					(doc, at, all) =>
						all.findIndex(
							(other) => canvasDocKey(other) === canvasDocKey(doc),
						) === at,
				);
			// The person closed the file or left while its editor was attached.
			if (
				!mountedRef.current ||
				!tabs.some((doc) => canvasDocKey(doc) === canvasDocKey(editor))
			)
				return;
			updateOpenedDocs(() => tabs);
			setSelectedDoc((current) =>
				current && canvasDocKey(current) === outputKey ? editor : current,
			);
			if (canvasSearch.workpiece === outputKey)
				writeCanvasSearch(
					{
						...canvasSearch,
						workpiece: canvasDocKey(editor),
						workpieces: canvasDocsSearchValue(tabs),
					},
					true,
				);
		})()
			.catch(() => {
				setReadOnlyOutputs((current) => new Set(current).add(outputId));
			})
			.finally(() => {
				attaching.delete(outputId);
			});
		// One attach per file: later renders must not restart it.
	}, [attachOutputId, workspaceId]);

	/* The file a selected app edits, when it is a Doc, Sheet or Slides editor. */
	const selectedEditedOutputId = useMemo(() => {
		if (selectedDoc?.type !== "gadget") return null;
		for (const [outputId, gadgetId] of outputEditors)
			if (gadgetId === selectedDoc.id) return outputId;
		return null;
	}, [outputEditors, selectedDoc]);
	const selectedShareItem = selectedEditedOutputId
		? { type: "output" as const, id: selectedEditedOutputId }
		: selectedDoc && selectedDoc.type !== "repository"
			? {
					type: selectedDoc.type,
					id: selectedDoc.id,
					onOpenReview: () => selectWorkpieceMode("activity"),
				}
			: undefined;
	const selectedFileEditorKind = useMemo(() => {
		if (selectedDoc?.type !== "gadget") return null;
		for (const [outputId, gadgetId] of outputEditors) {
			if (gadgetId !== selectedDoc.id) continue;
			return (
				outputs.data?.items.find((output) => output.id === outputId)?.kind ??
				null
			);
		}
		return null;
	}, [outputEditors, outputs.data?.items, selectedDoc]);
	const showSelectedAppData = selectedAppDataVisible && !selectedFileEditorKind;
	/* A file editor has no History; an old link to it shows the editor. A link
	   to Data shows the app to someone who cannot see its data. */
	const shownWorkpieceMode =
		(workpieceMode === "history" && selectedFileEditorKind) ||
		(workpieceMode === "data" && !showSelectedAppData) ||
		(workpieceMode === "operations" && !selectedIsRuntimeApp)
			? "workpiece"
			: workpieceMode;
	const fileEditorIds = new Set(outputEditors.values());
	// Use a stable DOM order even when the user reorders the tab strip:
	// a normal DOM move would reload the editor's iframe.
	const gadgetTabs = openedDocs
		.filter((doc) => doc.type === "gadget")
		.sort((a, b) => a.id.localeCompare(b.id));
	const showSelectedGadget =
		selectedDoc?.type === "gadget" &&
		workpieceMode !== "connections" &&
		workpieceMode !== "activity" &&
		workpieceMode !== "change-records" &&
		shownWorkpieceMode !== "data" &&
		shownWorkpieceMode !== "operations" &&
		(!narrow || mobilePane === "workpiece");

	const workpieceViewOptions = selectedDoc
		? canvasWorkpieceModeOptions(
				selectedDoc,
				selectedMediaKind ?? selectedOutputKind,
				selectedDraftCount,
				workpieceMode,
				selectedFileEditorKind,
				showSelectedAppData,
				selectedIsRuntimeApp,
			)
		: [];
	// A phone has room for one row above the open item, so the view tabs fold
	// into a menu on that row.
	const workpieceViewControls = !selectedDoc ? null : phone ? (
		<CanvasWorkpieceViewMenu
			draftCount={selectedDraftCount}
			onValueChange={selectWorkpieceMode}
			options={workpieceViewOptions}
			value={shownWorkpieceMode}
		/>
	) : (
		<SegmentedControl
			ariaLabel="Active workpiece view"
			className="canvas-workpiece-mode-switcher"
			compact
			onValueChange={selectWorkpieceMode}
			options={workpieceViewOptions}
			value={shownWorkpieceMode}
		/>
	);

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
					<div
						className="canvas-workspace-identity"
						data-open-item={selectedApp ? "" : undefined}
					>
						<Button
							aria-label={OS_COPY.workspace.allWorkspaces}
							className="canvas-workspace-back sm:hidden"
							title={OS_COPY.workspace.allWorkspaces}
							onClick={() => void navigate({ to: "/workspaces" })}
							size="icon-sm"
							variant="ghost"
						>
							<ArrowLeft size={16} />
						</Button>
						{selectedWorkspace ? (
							<EntityAvatar
								id={selectedWorkspace.id}
								name={selectedWorkspace.name}
								role={
									selectedWorkspace.visibility === "private"
										? "private"
										: undefined
								}
								image={selectedWorkspace.iconUrl}
								imageFit="contain"
								kind="workspace"
								className="canvas-workspace-avatar size-6 rounded-md"
							/>
						) : (
							<OrganizationMark
								className="canvas-workspace-mark"
								logoUrl={organizationWorkspace?.org.logoUrl}
								name={organizationWorkspace?.org.name ?? "Tedix"}
							/>
						)}
						<div className="canvas-workspace-title">
							{selectedWorkspace ? (
								<Breadcrumbs
									items={[
										{ label: "Workspaces", href: "/workspaces" },
										{
											label: selectedWorkspace.name,
											...(breadcrumbTitle
												? { href: `/workspace/${selectedWorkspace.id}` }
												: {}),
										},
										...(breadcrumbTitle
											? [
													{
														label: breadcrumbTitle,
														content:
															workspaceId &&
															breadcrumbItem &&
															breadcrumbItemKey ? (
																<WorkspaceBreadcrumbTitle
																	key={breadcrumbItemKey}
																	item={breadcrumbItem}
																	workspaceId={workspaceId}
																	renaming={
																		renamingItemKey === breadcrumbItemKey
																	}
																	onRenameChange={(renaming) =>
																		setRenamingItemKey(
																			renaming ? breadcrumbItemKey : null,
																		)
																	}
																/>
															) : undefined,
													},
												]
											: []),
									]}
								/>
							) : null}
							<h1
								className={`type-tedix-body${selectedWorkspace ? " sm:sr-only" : ""}`}
							>
								{breadcrumbTitle ?? selectedWorkspace?.name ?? surface.label}
							</h1>
							<p className="sr-only">
								{selectedWorkspace?.description || surface.description}
							</p>
						</div>
					</div>
					<PageActions className="canvas-workspace-actions">
						<CanvasPresence
							participants={workspaceParticipants}
							onOpenDoc={openOutputsPanelItem}
							openItem={
								selectedApp
									? { kind: "gadget", label: selectedApp.name }
									: selectedOutput
										? { kind: "output", label: selectedOutput.title }
										: null
							}
						/>
						{/* Activity and approvals: their one entry point. */}
						<ApprovalNotifications
							conversationId={activeConversationId}
							workspaceId={workspaceId}
						/>
						<TransportStatus />
						{/* The pane toggles on a wide screen, as one group; phones
					    switch panes from the bottom switcher instead. */}
						<Toolbar
							aria-label="Workspace panes"
							className="canvas-pane-toolbar"
							size="sm"
						>
							{stageOpen ? (
								<Toolbar.Button
									aria-controls={WORKSPACE_CHAT_PANE_ID}
									aria-expanded={!chatCollapsed}
									aria-label={
										chatCollapsed && unread?.chat
											? `Show chat, ${unread.chat} unread`
											: chatCollapsed
												? "Show chat"
												: "Hide chat"
									}
									className="canvas-chat-toggle"
									icon={
										<ChatCircle
											size={16}
											weight={
												chatCollapsed && unread?.chat ? "fill" : "regular"
											}
										/>
									}
									onClick={toggleChatCollapsed}
									title={`${chatCollapsed ? "Show chat" : "Hide chat"} (${workspaceShortcutLabel("Alt+B")})`}
								/>
							) : null}
							<Toolbar.Button
								aria-controls={WORKSPACE_OUTPUTS_PANEL_ID}
								aria-expanded={outputsPanelExpanded}
								aria-label={outputsPanelExpanded ? "Hide files" : "Show files"}
								className="canvas-files-toggle"
								icon={<FolderOpen size={16} />}
								onClick={() =>
									changeOutputsPanelExpanded(!outputsPanelExpanded)
								}
								title={`${outputsPanelExpanded ? "Hide files" : "Show files"} (${workspaceShortcutLabel("B")})`}
							/>
							{canvasView === "doc" && stageOpen ? (
								<Toolbar.Button
									aria-label="Focus"
									className="canvas-workspace-focus"
									icon={<ArrowsOut size={16} />}
									onClick={enterFocusMode}
									title="Focus on the open item"
								/>
							) : null}
						</Toolbar>
						<CanvasWorkspaceControls
							workspace={selectedWorkspace as OsWorkspace | undefined}
							showCreate={false}
							compactActions
							openItem={selectedShareItem}
							menuItems={workspaceMenuItems}
							onSelected={selectWorkspace}
							onArchived={() => selectWorkspace()}
						/>
					</PageActions>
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
					<aside
						aria-hidden={chatHidden || undefined}
						aria-label="Workspace chat"
						className="canvas-chat-pane"
						data-simple-mode={simpleMode}
						id={WORKSPACE_CHAT_PANE_ID}
						inert={chatHidden}
						ref={chatPaneRef}
					>
						<ChatOutputLinkContext.Provider value={chatOutputLinks}>
							{workspaceId === null ? (
								<CanvasStagePending />
							) : (
								<WorkspaceChat
									autoFocusComposer={simpleMode}
									onBrowseResources={showCanvasResources}
									stagedPreviewTarget={stagedPreviewTarget}
									onStagedPreviewChange={onStagedPreviewChange}
									conversationId={activeConversationId}
									listOpen={conversationListOpen}
									onConversationCreated={(conversationId) => {
										setActiveConversationId(conversationId);
										setConversationListOpen(false);
										writeCanvasSearch({
											...canvasSearch,
											conversation: conversationId,
											pane: conversationPane,
										});
									}}
									onOpenList={() => setConversationListOpen(true)}
									onSelectConversation={(conversationId) => {
										setActiveConversationId(conversationId);
										setConversationListOpen(false);
										writeCanvasSearch({
											...canvasSearch,
											conversation: conversationId ?? undefined,
											pane: conversationPane,
										});
									}}
									onSendMessageReady={registerWidgetFollowUp}
									onActivity={reportChatActivity}
									onConversations={setChatConversations}
									onOpenAgents={() => showPane("agents")}
									unreadByConversation={unreadByConversation}
									chatNotifications={chatNotifications}
									viewOnly={chatViewOnly}
									workspaceId={workspaceId}
								/>
							)}
						</ChatOutputLinkContext.Provider>
					</aside>
					{/* Stays in place while the pane is closed, so its width can animate. */}
					<div
						{...sidePanel.separator}
						aria-label="Resize side panel"
						className="canvas-chat-resizer"
					/>
					<section
						aria-label="Side panel"
						aria-hidden={!stageOpen || undefined}
						className="canvas-stage"
						data-simple-mode={simpleMode}
						data-staged-preview={closeStagedPreview ? "" : undefined}
						inert={!stageOpen}
						style={
							{
								"--canvas-panel-width": `${sidePanel.width}px`,
							} as CSSProperties
						}
					>
						<div
							className="canvas-staged-preview min-h-0 flex-1"
							hidden={!closeStagedPreview}
							ref={setStagedPreviewTarget}
						/>
						<ChatOutputLinkContext.Provider value={stageOutputLinks}>
							{canvasView !== null ? (
								<div
									className="canvas-workpiece-bar"
									data-file-editor={
										canvasView === "doc" && selectedFileEditorKind
											? ""
											: undefined
									}
									data-focus-ring="inset"
								>
									{openedDocs.length > 0 ? (
										<CanvasWorkpieceTabs
											gadgets={namedApps}
											mediaFiles={mediaFiles}
											participants={workspaceParticipants}
											onClose={closeCanvasDoc}
											onCloseOthers={closeOtherCanvasDocs}
											onCloseRight={closeCanvasDocsToRight}
											onCloseAll={closeAllCanvasDocs}
											onMove={moveCanvasDoc}
											onSelect={selectCanvasTab}
											opened={openedDocs}
											outputs={outputs.data?.items ?? []}
											repositoryTitles={repositoryTitles}
											rename={
												workspaceId && canAuthorWorkspace
													? {
															workspaceId,
															itemFor: renameItemFor,
															newEditorId,
															onNewEditorRenameFinished: () =>
																setNewEditorId(null),
														}
													: undefined
											}
											selectedKey={
												selectedDoc ? canvasDocKey(selectedDoc) : null
											}
										/>
									) : (
										// The view below names itself; Close keeps its place.
										<span aria-hidden className="canvas-panel-spacer" />
									)}
									<div className="canvas-workpiece-controls">
										<div
											className="canvas-workpiece-actions"
											ref={setWorkpieceActionsSlot}
										/>
										{canvasView === "doc" ? workpieceViewControls : null}
										<WithTooltip label="Close (Esc)">
											<Button
												aria-label="Close"
												className="canvas-stage-close"
												icon={<X size={16} />}
												onClick={closeStage}
												size="icon-sm"
												variant="ghost"
											/>
										</WithTooltip>
									</div>
								</div>
							) : null}
							{canvasView === "library" ? (
								<CanvasResourceRail
									workspaces={workspaces}
									workspaceId={workspaceId}
									gadgets={gadgets}
									outputs={outputLibrary}
									resources={resources}
									selectedDoc={
										selectedDoc?.type === "repository" ? null : selectedDoc
									}
									onSelectGadget={(gadgetId) => void selectGadget(gadgetId)}
									onOfficeEditorCreated={openNewOfficeEditor}
									onSelectOutput={selectOutput}
									onAddSource={() => setAddSourceOpen(true)}
									onFileGone={(ids) => {
										removeUnavailableDocs(
											(doc) =>
												doc.type !== "repository" && ids.includes(doc.id),
										);
									}}
								/>
							) : canvasView === "work" && workspaceId ? (
								<section
									aria-label="Workspace work"
									className="canvas-work-view flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
								>
									<Suspense fallback={<CanvasStagePending />}>
										<WorkspaceWorkPanel
											workspaceId={workspaceId}
											view={canvasSearch.workView}
											projectId={canvasSearch.workProject}
											onAddressChange={(next) =>
												writeCanvasSearch({ ...canvasSearch, ...next }, true)
											}
										/>
									</Suspense>
								</section>
							) : canvasView === "agents" && workspaceId ? (
								<div className="canvas-work-view flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
									<Suspense fallback={<CanvasStagePending />}>
										<WorkspaceAgentsPanel
											workspaceId={workspaceId}
											conversations={chatConversations}
											onOpenConversation={openAgentRun}
										/>
									</Suspense>
								</div>
							) : null}
							<div
								aria-labelledby={
									selectedDoc ? canvasWorkpieceTabId(selectedDoc) : undefined
								}
								className="canvas-stage-content"
								ref={stageContentRef}
								data-entering={
									selectedDoc !== null &&
									!opensInEditor &&
									!openingOutputId &&
									enteringKey === canvasDocKey(selectedDoc)
										? ""
										: undefined
								}
								data-has-workpiece={selectedDoc ? "" : undefined}
								data-workpiece-mode={workpieceMode}
								onAnimationEnd={(event) => {
									if (event.target === event.currentTarget)
										setEnteringKey(null);
								}}
								hidden={
									canvasView === "library" ||
									canvasView === "work" ||
									canvasView === "agents"
								}
								id={CANVAS_WORKPIECE_PANEL_ID}
								role="tabpanel"
							>
								{workspaceId !== null &&
									gadgetTabs.map((doc) => {
										const active =
											showSelectedGadget && doc.id === selectedDoc?.id;
										return (
											<CanvasGadgetTab
												key={`${workspaceId}:${doc.id}`}
												active={active}
												workspaceId={workspaceId}
												doc={doc}
												gadgetViewOverride={
													active && workpieceMode === "edit"
														? "source"
														: active && shownWorkpieceMode === "history"
															? "runs"
															: "preview"
												}
												focusMode={active && focusMode}
												onAppDraftSaved={() => selectWorkpieceMode("edit")}
												onOpenDrafts={() => selectWorkpieceMode("edit")}
												onAppDraftMerged={() =>
													selectWorkpieceMode("workpiece")
												}
												actionsSlot={active ? workpieceActionsSlot : null}
												onFocusModeChange={(focused) => {
													setFocusMode(focused);
													if (focused) {
														setResourceRailOpen(false);
														setMobilePane("workpiece");
													}
													writeCanvasSearch({
														...canvasSearch,
														pane: focused ? "workpiece" : canvasSearch.pane,
														focus: focused ? true : undefined,
													});
												}}
												onShare={
													selectedWorkspace
														? () => setFocusShareOpen(true)
														: undefined
												}
												sharesFile={fileEditorIds.has(doc.id)}
												onShowResources={showCanvasResources}
												onWidgetFollowUp={sendWidgetFollowUp}
											/>
										);
									})}
								{workspaceId !== null &&
								selectedDoc !== null &&
								(!narrow || mobilePane === "workpiece") ? (
									<Suspense fallback={<CanvasStagePending />}>
										{selectedDoc.type === "repository" ? (
											<CanvasRepositoryWorkpiece
												key={canvasDocKey(selectedDoc)}
												workspaceId={workspaceId}
												workItemId={selectedDoc.id}
												attemptId={selectedDoc.attemptId}
											/>
										) : workpieceMode === "connections" ? (
											<div className="canvas-secondary-view">
												<SectionHeader className="border-b border-kumo-line pb-4">
													<SectionHeading>
														<SectionTitle>Connections</SectionTitle>
														<SectionDescription className="max-w-3xl">
															{selectedDoc.type === "gadget"
																? "What this app can use, then everything attached to the workspace. Workers still need permission and approval to use them."
																: "Add resources from your connected apps. Workers still need permission and approval to use them."}
														</SectionDescription>
													</SectionHeading>
												</SectionHeader>
												<WorkspaceConnectionsBody
													workspaceId={workspaceId}
													documentType={selectedDoc.type}
													gadgetId={
														selectedDoc.type === "gadget"
															? selectedDoc.id
															: undefined
													}
												/>
											</div>
										) : shownWorkpieceMode === "data" &&
										  selectedDoc.type === "gadget" ? (
											<div className="canvas-secondary-view">
												<SectionHeader className="border-b border-kumo-line pb-4">
													<SectionHeading>
														<SectionTitle>Data</SectionTitle>
														<SectionDescription className="max-w-3xl">
															What this app saved. Only its owner and the people
															who can build it see this.
														</SectionDescription>
													</SectionHeading>
												</SectionHeader>
												<AppDataBrowser
													key={selectedDoc.id}
													workspaceId={workspaceId}
													gadgetId={selectedDoc.id}
													appState={selectedSavesAppState}
													serverStorage={selectedIsRuntimeApp}
													title={
														selectedGadgetDetail.data?.gadget.name ?? "This app"
													}
												/>
											</div>
										) : shownWorkpieceMode === "operations" &&
										  selectedDoc.type === "gadget" ? (
											<div className="canvas-secondary-view">
												<SectionHeader className="border-b border-kumo-line pb-4">
													<SectionHeading>
														<SectionTitle>Operations</SectionTitle>
														<SectionDescription className="max-w-3xl">
															The actions this app declares. Effects are the
															author's own labels, not a guarantee.
														</SectionDescription>
													</SectionHeading>
												</SectionHeader>
												<AppOperationsList
													key={selectedDoc.id}
													workspaceId={workspaceId}
													gadgetId={selectedDoc.id}
												/>
											</div>
										) : workpieceMode === "change-records" ? (
											<div className="canvas-secondary-view">
												<SectionHeader className="border-b border-kumo-line pb-4">
													<SectionHeading>
														<SectionTitle>Change records</SectionTitle>
														<SectionDescription className="max-w-3xl">
															What agents and apps changed in this workspace,
															for the days you choose.
														</SectionDescription>
													</SectionHeading>
												</SectionHeader>
												<WorkspaceChangeRecordsPanel
													workspaceId={workspaceId}
												/>
											</div>
										) : workpieceMode === "activity" ? (
											<div className="canvas-secondary-view">
												<SectionHeader className="border-b border-kumo-line pb-4">
													<SectionHeading>
														<SectionTitle id="canvas-proposals-title">
															Review changes
														</SectionTitle>
														<SectionDescription className="max-w-3xl">
															Check suggested edits, then approve and apply
															them. Your saved version stays unchanged until you
															apply a change.
														</SectionDescription>
													</SectionHeading>
												</SectionHeader>
												<PageSection aria-labelledby="canvas-proposals-title">
													<CanvasProposals
														showHeading={false}
														documentId={selectedDoc.id}
														documentType={selectedDoc.type}
														onMerged={() => {
															void queryClient.invalidateQueries({
																queryKey:
																	selectedDoc.type === "gadget"
																		? canvasGadgetDetailQueryOptions(
																				workspaceId,
																				selectedDoc.id,
																			).queryKey
																		: outputDetailQueryOptions(selectedDoc.id)
																				.queryKey,
															});
														}}
														workspaceId={workspaceId}
													/>
												</PageSection>
												{selectedDoc.type === "gadget" && (
													<AppReviewRounds gadgetId={selectedDoc.id} />
												)}
											</div>
										) : opensInEditor ? (
											<EditorOpening workspaceId={workspaceId} />
										) : selectedDoc.type === "output" ? (
											<CanvasOutputView
												key={canvasDocKey(selectedDoc)}
												workspaceId={workspaceId}
												outputId={selectedDoc.id}
												mediaKind={selectedMediaKind}
												onOpenEditor={(gadgetId) => void selectGadget(gadgetId)}
												focusMode={focusMode}
												onFocusModeChange={(focused) => {
													setFocusMode(focused);
													writeCanvasSearch({
														...canvasSearch,
														focus: focused ? true : undefined,
													});
												}}
												onShare={
													selectedWorkspace
														? () => setFocusShareOpen(true)
														: undefined
												}
											/>
										) : null}
									</Suspense>
								) : unresolvedWorkpiece ? (
									<Empty appearance="quiet" data-canvas-workpiece-missing="">
										<EmptyHeader>
											<EmptyMedia variant="icon">
												<FileX size={20} />
											</EmptyMedia>
											<EmptyTitle>
												{missingWorkpieceCopy(unresolvedWorkpiece).title}
											</EmptyTitle>
											<EmptyDescription>
												{missingWorkpieceCopy(unresolvedWorkpiece).description}
											</EmptyDescription>
										</EmptyHeader>
										<EmptyContent>
											<div className="flex flex-wrap items-center justify-center gap-2">
												<Button onClick={showCanvasResources} size="sm">
													Browse this workspace
												</Button>
												{unresolvedWorkpiece.type === "output" ? (
													<Button
														onClick={() => void navigate({ to: "/outputs" })}
														size="sm"
														variant="secondary"
													>
														Search all documents
													</Button>
												) : null}
											</div>
										</EmptyContent>
									</Empty>
								) : /* A document-less workspace has nothing to show yet: the
						       stage stays blank (and, in simpleMode, collapsed). */ null}
							</div>
						</ChatOutputLinkContext.Provider>
					</section>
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

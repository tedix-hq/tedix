import { Columns, FileX } from "@phosphor-icons/react";
import {
	type ComponentProps,
	type CSSProperties,
	type SetStateAction,
	type Dispatch,
	type RefObject,
	type ReactNode,
	lazy,
	Suspense,
	useState,
} from "react";
import { CanvasStagePending } from "@/routes/-pending";
import { germanCopy } from "@/shared/os-copy-de";
import { AppLoading, EditorOpening } from "@/components/app-loading";
import { WORKSPACE_CLOUD_BROWSER_ENTRY } from "@tedix/api-contract/schemas/app-entries";
import {
	CANVAS_WORKPIECE_PANEL_ID,
	CanvasWorkpieceTabs,
	canvasWorkpieceTabId,
} from "@/components/canvas-workpiece-tabs";
import { KeepAliveProvider } from "@/components/keep-alive";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	canvasDocKey,
	isSidePanelView,
	type CanvasSearch,
	type CanvasWorkpieceSelection,
	type CanvasMobilePane,
	type CanvasWorkpieceMode,
	type SidePanelView,
} from "@/lib/canvas-search";
import { missingWorkpieceCopy } from "./canvas-connections";
import { CanvasStageControls } from "./canvas-stage-controls";
import { CanvasStageWorkpiece } from "./canvas-stage-workpiece";
import {
	PersonBrowserMenu,
	PersonBrowserSlot,
	PersonBrowserTab,
} from "./person-browser-tabs";
import { SidePanelBrowser, SidePanelTabs } from "./side-panel-tabs";
import type { useCanvasPanelViews } from "./use-canvas-panel-views";
import type { QueryClient } from "@tanstack/react-query";
import type { UseNavigateResult } from "@tanstack/react-router";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import type { MissingWorkpiece } from "./use-canvas-stage-state";
import type { useWorkspacePresence } from "@/lib/workspace-presence";
import type {
	canvasColumnView,
	useCanvasPanelResize,
} from "./canvas-layout-state";
import type { WorkspaceMenuItem } from "@/components/workspace-item-menu";

const CanvasResourceRail = lazy(async () => ({
	default: (await import("./canvas-resource-rail")).CanvasResourceRail,
}));
const SideChatBody = lazy(async () => ({
	default: (await import("./chat-side-chat")).SideChatBody,
}));
const WorkspaceAppRenderer = lazy(async () => ({
	default: (await import("./workspace-app-renderer")).WorkspaceAppRenderer,
}));
// Keep the editor family off the workspace route's first-paint chunk graph.
const CanvasDocPanel = lazy(async () => ({
	default: (await import("@/components/canvas-doc-panel")).CanvasDocPanel,
}));

function CanvasGadgetTab({
	split,
	...props
}: ComponentProps<typeof CanvasDocPanel> & { split: boolean }) {
	const [opened, setOpened] = useState(props.active);
	if (props.active && !opened) setOpened(true);
	// Load tabs on first use, then hide their existing DOM on switch. Moving
	// an iframe to another pane can reload it and lose unfinished input.
	if (!opened) return null;
	return (
		<div
			aria-labelledby={split ? canvasWorkpieceTabId(props.doc) : undefined}
			className="canvas-gadget-pane"
			hidden={!props.active}
			role={split ? "region" : undefined}
		>
			<Suspense
				fallback={
					props.file && props.gadgetViewOverride === "preview" ? (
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

const WorkspaceWorkPanel = lazy(async () => ({
	default: (await import("@/components/workspace-work-panel"))
		.WorkspaceWorkPanel,
}));
const WorkspaceAgentsPanel = lazy(async () => ({
	default: (await import("@/components/workspace-agents-panel"))
		.WorkspaceAgentsPanel,
}));

export function CanvasStagePane({
	phone,
	queryClient,
	navigate,
	canvasSearch,
	selectedDoc,
	newEditorId,
	setNewEditorId,
	setAddSourceOpen,
	setResourceRailOpen,
	workpieceActionsSlot,
	setWorkpieceActionsSlot,
	focusMode,
	setFocusMode,
	setFocusShareOpen,
	mobilePane,
	setMobilePane,
	openedDocs,
	narrow,
	enteringKey,
	setEnteringKey,
	workpieceMode,
	setStagedPreviewTarget,
	closeStagedPreview,
	sendWidgetFollowUp,
	chatConversations,
	writeCanvasSearch,
	stageContentRef,
	workspaceDetail,
	selectedWorkspace,
	workspaceId,
	repositoryTitles,
	canAuthorWorkspace,
	outputLibrary,
	resources,
	gadgets,
	outputs,
	mediaFiles,
	namedApps,
	outputEditors,
	openingOutputId,
	selectedGadgetDetail,
	selectedIsRuntimeApp,
	selectedSavesAppState,
	selectedMediaKind,
	workspaceParticipants,
	removeUnavailableDocs,
	selectGadget,
	selectOutput,
	showCanvasResources,
	openNewOfficeEditor,
	openAgentRun,
	selectWorkpieceMode,
	unresolvedWorkpiece,
	itemLoadError,
	simpleMode,
	canvasView,
	stageOpen,
	sidePanel,
	closeStage,
	closeCanvasDoc,
	closeOtherCanvasDocs,
	closeCanvasDocsToRight,
	closeAllCanvasDocs,
	selectCanvasTab,
	moveCanvasDoc,
	renameItemFor,
	opensInEditor,
	selectedFileEditorKind,
	shownWorkpieceMode,
	editedOutputIds,
	gadgetTabs,
	showSelectedGadget,
	workpieceViewControls,
	panel,
}: {
	queryClient: QueryClient;
	navigate: UseNavigateResult<"/workspace/$workspaceId">;
	canvasSearch: CanvasSearch;
	selectedDoc: CanvasWorkpieceSelection | null;
	newEditorId: string | null;
	setNewEditorId: Dispatch<SetStateAction<string | null>>;
	setAddSourceOpen: Dispatch<SetStateAction<boolean>>;
	setResourceRailOpen: Dispatch<SetStateAction<boolean>>;
	workpieceActionsSlot: HTMLDivElement | null;
	setWorkpieceActionsSlot: Dispatch<SetStateAction<HTMLDivElement | null>>;
	focusMode: boolean;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	setFocusShareOpen: Dispatch<SetStateAction<boolean>>;
	phone: boolean;
	mobilePane: CanvasMobilePane;
	setMobilePane: Dispatch<SetStateAction<CanvasMobilePane>>;
	openedDocs: CanvasWorkpieceSelection[];
	narrow: boolean;
	enteringKey: string | null;
	setEnteringKey: Dispatch<SetStateAction<string | null>>;
	workpieceMode: CanvasWorkpieceMode;
	setStagedPreviewTarget: Dispatch<SetStateAction<HTMLDivElement | null>>;
	closeStagedPreview: (() => void) | null;
	sendWidgetFollowUp: (message: string) => void;
	chatConversations: readonly ConversationSummary[];
	writeCanvasSearch: (next: CanvasSearch, replace?: boolean) => void;
	stageContentRef: RefObject<HTMLDivElement | null>;
	workspaceDetail: ReturnType<typeof useCanvasWorkspaceData>["workspaceDetail"];
	selectedWorkspace: ReturnType<
		typeof useCanvasWorkspaceData
	>["selectedWorkspace"];
	workspaceId: string | null;
	repositoryTitles: Map<string, string>;
	canAuthorWorkspace: boolean;
	outputLibrary: ReturnType<typeof useCanvasWorkspaceData>["outputLibrary"];
	resources: ReturnType<typeof useCanvasWorkspaceData>["resources"];
	gadgets: ReturnType<typeof useCanvasWorkspaceData>["gadgets"];
	outputs: ReturnType<typeof useCanvasWorkspaceData>["outputs"];
	mediaFiles: Map<string, "audio" | "video" | "image" | "pdf">;
	namedApps: ReturnType<typeof useCanvasWorkspaceData>["namedApps"];
	outputEditors: ReadonlyMap<string, string>;
	openingOutputId: string | undefined;
	selectedGadgetDetail: ReturnType<
		typeof useCanvasWorkspaceData
	>["selectedGadgetDetail"];
	selectedIsRuntimeApp: boolean;
	selectedSavesAppState: boolean;
	selectedMediaKind: "audio" | "video" | "image" | "pdf" | undefined;
	workspaceParticipants: ReturnType<typeof useWorkspacePresence>;
	removeUnavailableDocs: (
		matches: (doc: CanvasWorkpieceSelection) => boolean,
	) => boolean;
	selectGadget: (gadgetId: string) => Promise<void>;
	selectOutput: (outputId: string) => void;
	showCanvasResources: () => void;
	openNewOfficeEditor: (gadgetId: string) => void;
	openAgentRun: (conversationId: string) => void;
	selectWorkpieceMode: (mode: CanvasWorkpieceMode) => void;
	unresolvedWorkpiece: MissingWorkpiece | null;
	/** The lists a linked item opens from could not be read. */
	itemLoadError: { error: Error | null; retry: () => void } | null;
	simpleMode: boolean;
	canvasView: ReturnType<typeof canvasColumnView>;
	stageOpen: boolean;
	sidePanel: ReturnType<typeof useCanvasPanelResize>;
	closeStage: () => void;
	closeCanvasDoc: (closingKey: string) => void;
	closeOtherCanvasDocs: (keepKey: string) => void;
	closeCanvasDocsToRight: (key: string) => void;
	closeAllCanvasDocs: () => void;
	selectCanvasTab: (doc: CanvasWorkpieceSelection) => void;
	moveCanvasDoc: (key: string, beforeKey: string) => void;
	renameItemFor: (
		doc: CanvasWorkpieceSelection,
	) => WorkspaceMenuItem | undefined;
	opensInEditor: boolean;
	selectedFileEditorKind:
		| "video"
		| "document"
		| "presentation"
		| "sheet"
		| null;
	shownWorkpieceMode: CanvasWorkpieceMode;
	editedOutputIds: ReadonlyMap<string, string>;
	gadgetTabs: { type: "gadget"; id: string }[];
	showSelectedGadget: boolean;
	workpieceViewControls: ReactNode;
	panel: Pick<
		ReturnType<typeof useCanvasPanelViews>,
		| "rail"
		| "closeSideChat"
		| "side"
		| "browserLive"
		| "cloudBrowser"
		| "presentation"
		| "setBrowserTarget"
		| "personBrowser"
	> & {
		tabs: readonly SidePanelView[];
		onSelect: (view: SidePanelView) => void;
	};
}) {
	const { rail, side, personBrowser } = panel;
	const panelView = isSidePanelView(canvasView) ? canvasView : null;
	const personShown =
		panelView === "person-browser" ? personBrowser.selected : null;
	const shareItem = selectedWorkspace
		? () => setFocusShareOpen(true)
		: undefined;
	const [pair, setPair] = useState<{
		workspaceId: string | null;
		appIds: readonly [string, string];
	} | null>(null);
	const openApps = namedApps.filter(
		(app) =>
			!editedOutputIds.has(app.id) &&
			gadgetTabs.some(({ id }) => id === app.id),
	);
	const pairIsOpen =
		pair?.workspaceId === workspaceId &&
		pair.appIds.every((id) => openApps.some((app) => app.id === id));
	if (pair && !pairIsOpen) setPair(null);
	const selectedAppId = selectedDoc?.type === "gadget" ? selectedDoc.id : null;
	const otherApps = openApps.filter(({ id }) => id !== selectedAppId);
	const canSplit =
		!narrow &&
		!focusMode &&
		!closeStagedPreview &&
		canvasView === "doc" &&
		showSelectedGadget &&
		shownWorkpieceMode === "workpiece" &&
		selectedAppId !== null &&
		openApps.some(({ id }) => id === selectedAppId) &&
		otherApps.length > 0;
	const splitAppIds =
		canSplit && pairIsOpen && pair.appIds.includes(selectedAppId)
			? pair.appIds
			: null;
	return (
		<section
			aria-label={germanCopy("Side panel", "Seitenleiste")}
			aria-hidden={!stageOpen || undefined}
			className="canvas-stage"
			data-simple-mode={simpleMode}
			data-app-split={splitAppIds ? "" : undefined}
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
			<KeepAliveProvider>
				{stageOpen && canvasView === null && !closeStagedPreview ? (
					workspaceId ? (
						<EditorOpening
							workspaceId={workspaceId}
							label="Opening the file or app…"
						/>
					) : (
						<CanvasStagePending />
					)
				) : null}
				{canvasView !== null ? (
					<div
						className="canvas-workpiece-bar @container/file-bar"
						data-wraps={
							canvasView === "doc" &&
							// On a phone, several tabs get a row of their own.
							((selectedFileEditorKind ? !phone : showSelectedGadget) ||
								(phone && openedDocs.length > 1) ||
								personBrowser.available ||
								(rail && panel.tabs.length > 0))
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
								outputEditors={outputEditors}
								repositoryTitles={repositoryTitles}
								rename={
									workspaceId && canAuthorWorkspace
										? {
												workspaceId,
												itemFor: renameItemFor,
												newEditorId,
												onNewEditorRenameFinished: () => setNewEditorId(null),
											}
										: undefined
								}
								selectedKey={
									selectedDoc && !panelView ? canvasDocKey(selectedDoc) : null
								}
							/>
						) : panel.tabs.length === 0 ? (
							// The view below names itself; Close keeps its place.
							<span aria-hidden className="canvas-panel-spacer" />
						) : null}
						{rail || personBrowser.available ? (
							<div className="flex min-w-0 max-w-full items-center gap-1">
								<SidePanelTabs
									browser={rail !== null && panel.tabs.includes("browser")}
									browserLive={rail !== null && panel.browserLive}
									sideChats={rail ? side.tabs : []}
									closedSideChats={side.closed}
									shown={panelView === "side" ? side.session?.id : panelView}
									compact={openedDocs.length > 0}
									leadingTabs={personBrowser.tabs.map((tab) => (
										<PersonBrowserTab
											key={tab.key}
											tab={tab}
											active={tab.key === personShown}
											onSelect={() => panel.onSelect("person-browser")}
										/>
									))}
									leadingItems={
										<PersonBrowserMenu available={personBrowser.available} />
									}
									onDockBrowser={() => rail?.dockBrowser(true)}
									onFloatBrowser={() => rail?.dockBrowser(false)}
									onShowBrowser={() => panel.onSelect("browser")}
									onNewSideChat={side.newSideChat}
									onShowSideChat={side.show}
									onCloseSideChat={panel.closeSideChat}
								/>
							</div>
						) : null}
						{openedDocs.length === 0 && panel.tabs.length > 0 ? (
							<span aria-hidden className="flex-1" />
						) : null}
						<CanvasStageControls
							actionsHidden={panelView !== null}
							actionsRef={setWorkpieceActionsSlot}
							onClose={closeStage}
						>
							{canSplit && (
								<DropdownMenu>
									<DropdownMenuTrigger
										render={
											<Button
												icon={<Columns size={16} />}
												size="sm"
												variant={splitAppIds ? "secondary" : "ghost"}
											/>
										}
									>
										{germanCopy("Side by side", "Nebeneinander")}
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										{splitAppIds && (
											<DropdownMenuItem onClick={() => setPair(null)}>
												{germanCopy("Show one app", "Eine App anzeigen")}
											</DropdownMenuItem>
										)}
										{otherApps.map(({ id, name }) => (
											<DropdownMenuItem
												key={id}
												onClick={() =>
													setPair({ workspaceId, appIds: [selectedAppId, id] })
												}
											>
												{germanCopy(
													`Show with ${name}`,
													`Mit ${name} anzeigen`,
												)}
											</DropdownMenuItem>
										))}
									</DropdownMenuContent>
								</DropdownMenu>
							)}
							{canvasView === "doc" ? workpieceViewControls : null}
						</CanvasStageControls>
					</div>
				) : null}
				{canvasView === "library" ? (
					<Suspense fallback={<CanvasStagePending />}>
						<CanvasResourceRail
							canAuthorWorkspace={canAuthorWorkspace}
							workspaceDetail={workspaceDetail}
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
									(doc) => doc.type !== "repository" && ids.includes(doc.id),
								);
							}}
						/>
					</Suspense>
				) : canvasView === "work" && workspaceId ? (
					<section
						aria-label="Workspace work"
						className="canvas-work-view flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
					>
						<Suspense fallback={<CanvasStagePending />}>
							<WorkspaceWorkPanel
								key={workspaceId}
								workspaceId={workspaceId}
								workspaceName={selectedWorkspace?.name}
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
				<SidePanelBrowser
					hidden={panelView !== "browser"}
					live={panel.browserLive && !panel.presentation}
					idle={
						stageOpen && panelView === "browser" && panel.cloudBrowser ? (
							<Suspense fallback={<AppLoading className="h-60" />}>
								<WorkspaceAppRenderer
									key={`${panel.cloudBrowser.workspaceId}:${panel.cloudBrowser.conversationId}`}
									workspaceId={panel.cloudBrowser.workspaceId}
									browserPresentation={panel.presentation}
									manifest={{
										entry: WORKSPACE_CLOUD_BROWSER_ENTRY,
										capabilities: [],
										config: {
											conversationId: panel.cloudBrowser.conversationId,
										},
									}}
								/>
							</Suspense>
						) : undefined
					}
					targetRef={panel.setBrowserTarget}
				/>
				{personShown !== null && stageOpen && !closeStagedPreview ? (
					<PersonBrowserSlot
						selected={personShown}
						cramped={personBrowser.cramped}
						canFloat={
							!personBrowser.tabs.find((tab) => tab.key === personShown)?.tedi
						}
					/>
				) : null}
				{rail &&
				side.session &&
				// A saved side chat connects once it is looked at.
				(side.request > 0 || panelView === "side") ? (
					<div
						role="tabpanel"
						aria-label={germanCopy("Side chat", "Nebenchat")}
						hidden={panelView !== "side"}
						className="flex min-h-0 flex-1 flex-col"
					>
						<Suspense fallback={<CanvasStagePending />}>
							<SideChatBody
								key={side.session.id}
								session={side.session}
								onCreated={side.body.onCreated}
								onConversations={side.body.onConversations}
								onOpenChange={side.body.onOpenChange}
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
						if (event.target === event.currentTarget) setEnteringKey(null);
					}}
					hidden={
						canvasView === "library" ||
						canvasView === "work" ||
						canvasView === "agents" ||
						panelView !== null
					}
					id={CANVAS_WORKPIECE_PANEL_ID}
					role="tabpanel"
				>
					{workspaceId !== null &&
						gadgetTabs.map((doc) => {
							const selected = showSelectedGadget && doc.id === selectedAppId;
							const split = splitAppIds?.includes(doc.id) ?? false;
							const active = selected || split;
							const outputId = editedOutputIds.get(doc.id);
							const output = outputs.data?.items.find(
								({ id }) => id === outputId,
							);
							return (
								<CanvasGadgetTab
									key={`${workspaceId}:${doc.id}`}
									active={active}
									split={split}
									passage={selected ? canvasSearch.passage : undefined}
									workspaceId={workspaceId}
									doc={doc}
									gadgetViewOverride={
										selected && workpieceMode === "edit"
											? "source"
											: selected && shownWorkpieceMode === "history"
												? "runs"
												: "preview"
									}
									focusMode={selected && focusMode}
									onAppDraftSaved={
										selected ? () => selectWorkpieceMode("edit") : undefined
									}
									onOpenDrafts={
										selected ? () => selectWorkpieceMode("edit") : undefined
									}
									onAppDraftMerged={
										selected
											? () => selectWorkpieceMode("workpiece")
											: undefined
									}
									actionsSlot={selected ? workpieceActionsSlot : null}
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
									onShare={selected ? shareItem : undefined}
									file={
										outputId
											? {
													outputId,
													title: output?.title ?? "This file",
													kind: output?.kind,
												}
											: undefined
									}
									onShowResources={showCanvasResources}
									onWidgetFollowUp={sendWidgetFollowUp}
								/>
							);
						})}
					{workspaceId !== null &&
					selectedDoc !== null &&
					(!narrow || mobilePane === "workpiece") ? (
						<Suspense fallback={<CanvasStagePending />}>
							<CanvasStageWorkpiece
								queryClient={queryClient}
								workspaceId={workspaceId}
								selectedDoc={selectedDoc}
								passage={canvasSearch.passage}
								page={canvasSearch.page}
								workpieceMode={workpieceMode}
								shownWorkpieceMode={shownWorkpieceMode}
								selectedSavesAppState={selectedSavesAppState}
								selectedIsRuntimeApp={selectedIsRuntimeApp}
								selectedGadgetName={selectedGadgetDetail.data?.gadget.name}
								opensInEditor={opensInEditor}
								selectedMediaKind={selectedMediaKind}
								onOpenEditor={(gadgetId) => void selectGadget(gadgetId)}
								focusMode={focusMode}
								onFocusModeChange={(focused) => {
									setFocusMode(focused);
									writeCanvasSearch({
										...canvasSearch,
										focus: focused ? true : undefined,
									});
								}}
								onShare={shareItem}
							/>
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
									{unresolvedWorkpiece.doc.type === "output" ? (
										<Button
											onClick={() => void navigate({ to: "/outputs" })}
											size="sm"
											variant="secondary"
										>
											All files
										</Button>
									) : null}
								</div>
							</EmptyContent>
						</Empty>
					) : itemLoadError ? (
						<div className="p-4">
							<LoadError
								title="This item couldn't be opened"
								error={itemLoadError.error}
								onRetry={itemLoadError.retry}
							/>
						</div>
					) : /* A document-less workspace has nothing to show yet: the
		       stage stays blank (and, in simpleMode, collapsed). */ null}
				</div>
			</KeepAliveProvider>
		</section>
	);
}

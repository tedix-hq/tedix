import { WorkspaceChangeRecordsPanel } from "@/components/workspace-change-records-panel";
import { WithTooltip } from "@/components/kumo/tooltip";
import { FileX, X } from "@phosphor-icons/react";
import {
	type ComponentProps,
	type CSSProperties,
	type SetStateAction,
	type Dispatch,
	type RefObject,
	type ContextType,
	type ReactNode,
	lazy,
	Suspense,
	useState,
} from "react";
import { CanvasStagePending } from "@/routes/-pending";
import { EditorOpening } from "@/components/app-loading";
import { AppDataBrowser } from "@/components/app-data-browser";
import { AppOperationsList } from "@/components/app-operations-list";
import { AppReviewRounds } from "@/components/app-review-rounds";
import { CanvasProposals } from "@/components/canvas-proposals";
import { CanvasResourceRail } from "@/components/canvas-resource-rail";
import {
	CANVAS_WORKPIECE_PANEL_ID,
	CanvasWorkpieceTabs,
	canvasWorkpieceTabId,
} from "@/components/canvas-workpiece-tabs";
import { ChatOutputLinkContext } from "@/components/chat-markdown";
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
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	canvasDocKey,
	type CanvasSearch,
	type CanvasWorkpieceSelection,
	type CanvasMobilePane,
	type CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import {
	WorkspaceConnectionsBody,
	missingWorkpieceCopy,
} from "./canvas-connections";
import type { QueryClient } from "@tanstack/react-query";
import type { UseNavigateResult } from "@tanstack/react-router";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import type { useWorkspacePresence } from "@/lib/workspace-presence";
import type {
	canvasColumnView,
	useCanvasPanelResize,
} from "./canvas-layout-state";
import type { WorkspaceMenuItem } from "@/components/workspace-item-menu";

export function CanvasAddSourceDialog({
	workspaceId,
	addSourceOpen,
	setAddSourceOpen,
}: {
	workspaceId: string | null;
	addSourceOpen: boolean;
	setAddSourceOpen: Dispatch<SetStateAction<boolean>>;
}) {
	return (
		<Dialog
			open={workspaceId !== null && addSourceOpen}
			onOpenChange={setAddSourceOpen}
		>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>Add a connected source</DialogTitle>
					<DialogDescription>
						Attach an account or file from a connected app. Tedis still need
						permission and approval to use it.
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
	);
}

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

const WorkspaceWorkPanel = lazy(async () => ({
	default: (await import("@/components/workspace-work-panel"))
		.WorkspaceWorkPanel,
}));
const WorkspaceAgentsPanel = lazy(async () => ({
	default: (await import("@/components/workspace-agents-panel"))
		.WorkspaceAgentsPanel,
}));

export function CanvasStagePane({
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
	workspaces,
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
	openingOutputId,
	selectedGadgetDetail,
	selectedIsRuntimeApp,
	selectedSavesAppState,
	selectedMediaKind,
	workspaceParticipants,
	removeUnavailableDocs,
	selectGadget,
	selectOutput,
	stageOutputLinks,
	showCanvasResources,
	openNewOfficeEditor,
	openAgentRun,
	selectWorkpieceMode,
	unresolvedWorkpiece,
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
	fileEditorIds,
	gadgetTabs,
	showSelectedGadget,
	workpieceViewControls,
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
	workspaces: ReturnType<typeof useCanvasWorkspaceData>["workspaces"];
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
	stageOutputLinks: ContextType<typeof ChatOutputLinkContext>;
	showCanvasResources: () => void;
	openNewOfficeEditor: (gadgetId: string) => void;
	openAgentRun: (conversationId: string) => void;
	selectWorkpieceMode: (mode: CanvasWorkpieceMode) => void;
	unresolvedWorkpiece: CanvasWorkpieceSelection | null;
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
	fileEditorIds: Set<string>;
	gadgetTabs: { type: "gadget"; id: string }[];
	showSelectedGadget: boolean;
	workpieceViewControls: ReactNode;
}) {
	return (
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
							canvasView === "doc" && selectedFileEditorKind ? "" : undefined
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
												onNewEditorRenameFinished: () => setNewEditorId(null),
											}
										: undefined
								}
								selectedKey={selectedDoc ? canvasDocKey(selectedDoc) : null}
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
								(doc) => doc.type !== "repository" && ids.includes(doc.id),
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
						if (event.target === event.currentTarget) setEnteringKey(null);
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
							const active = showSelectedGadget && doc.id === selectedDoc?.id;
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
									onAppDraftMerged={() => selectWorkpieceMode("workpiece")}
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
											selectedDoc.type === "gadget" ? selectedDoc.id : undefined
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
												What this app saved. Only its owner and the people who
												can build it see this.
											</SectionDescription>
										</SectionHeading>
									</SectionHeader>
									<AppDataBrowser
										key={selectedDoc.id}
										workspaceId={workspaceId}
										gadgetId={selectedDoc.id}
										appState={selectedSavesAppState}
										serverStorage={selectedIsRuntimeApp}
										title={selectedGadgetDetail.data?.gadget.name ?? "This app"}
									/>
								</div>
							) : shownWorkpieceMode === "operations" &&
							  selectedDoc.type === "gadget" ? (
								<div className="canvas-secondary-view">
									<SectionHeader className="border-b border-kumo-line pb-4">
										<SectionHeading>
											<SectionTitle>Operations</SectionTitle>
											<SectionDescription className="max-w-3xl">
												The actions this app declares. Effects are the author's
												own labels, not a guarantee.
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
												What agents and apps changed in this workspace, for the
												days you choose.
											</SectionDescription>
										</SectionHeading>
									</SectionHeader>
									<WorkspaceChangeRecordsPanel workspaceId={workspaceId} />
								</div>
							) : workpieceMode === "activity" ? (
								<div className="canvas-secondary-view">
									<SectionHeader className="border-b border-kumo-line pb-4">
										<SectionHeading>
											<SectionTitle id="canvas-proposals-title">
												Review changes
											</SectionTitle>
											<SectionDescription className="max-w-3xl">
												Check suggested edits, then approve and apply them. Your
												saved version stays unchanged until you apply a change.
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
	);
}

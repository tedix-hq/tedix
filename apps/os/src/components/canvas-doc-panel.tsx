import {
	GadgetTiming,
	GadgetDrawn,
	useGadgetTiming,
} from "./use-gadget-timing";
import { KeepAliveSlot } from "@/components/keep-alive";
import { WorkspaceAppRunsInfo } from "@/components/workspace-app-runs-info";
import { lazy, Suspense, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { gadgetExecutionToolResult } from "@/components/canvas-gadget-execution-result";
import { CanvasGadgetExecutions } from "@/components/canvas-gadget-executions";
import { CanvasDocumentRecovery } from "@/components/canvas-document-recovery";
import { CanvasProposals } from "@/components/canvas-proposals";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { PendingAppEditBanner } from "@/components/app-edit-approval";
import { Card, CardContent } from "@/components/kumo/card";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	OutputWorkshopCommandBar,
	OutputWorkshopIdentity,
} from "@/components/output-workshop";
import { AppRuntimePreview } from "@/components/app-runtime-panel";
import { AppRuntimeDrafts } from "@/components/app-runtime-drafts";
import { isAppDraftProposal } from "@/lib/app-runtime-drafts";
import { type CanvasDocSelection } from "@/lib/canvas-search";
import { orpcErrorReason } from "@/lib/orpc-error";
import { LoadingArea } from "@/components/loading-area";
import { EditorOpening } from "@/components/app-loading";
import { CanvasCodeWorkbench } from "@/components/canvas-code-workbench";
import { CanvasDocStatusActions } from "@/components/canvas-doc-toolbar";
import { GADGET_VIEW_OPTIONS } from "@/components/canvas-doc-options";
import type { OutputFile } from "@/components/output-file-actions";
import { useCanvasDoc } from "@/components/use-canvas-doc";

// A Doc, Sheet or presentation needs neither of these to open.
const WorkspaceAppRenderer = lazy(() =>
	import("@/components/workspace-app-renderer").then((module) => ({
		default: module.WorkspaceAppRenderer,
	})),
);
const WidgetFrame = lazy(() =>
	import("@/components/widget-frame").then((module) => ({
		default: module.WidgetFrame,
	})),
);

export function CanvasDocPanel({
	active,
	passage,
	workspaceId,
	doc,
	gadgetViewOverride,
	onAppDraftSaved,
	onOpenDrafts,
	onAppDraftMerged,
	focusMode,
	onFocusModeChange,
	onShare,
	file,
	onShowResources,
	onWidgetFollowUp,
	actionsSlot,
}: {
	active: boolean;
	passage?: string;
	workspaceId: string;
	doc: Extract<CanvasDocSelection, { type: "gadget" }>;
	/**
	 * The host's view of an app. "source" is the host's Edit view, where the
	 * app's waiting drafts render above its code.
	 */
	gadgetViewOverride?: "preview" | "source" | "drafts" | "runs";
	onAppDraftSaved?: () => void;
	/** Opens the host's Edit view from the App view's drafts banner. */
	onOpenDrafts?: () => void;
	/** A draft accepted in the host's Edit view: show the app it became. */
	onAppDraftMerged?: () => void;
	focusMode: boolean;
	/**
	 * The tab row's action area. An app's status and actions render there, so
	 * the app view has one toolbar; without a slot (or in focus mode, where the
	 * tab row is hidden) they stay in this panel's own header.
	 */
	actionsSlot?: HTMLElement | null;
	onFocusModeChange: (focused: boolean) => void;
	/** Opens the Share dialog on this app or file. */
	onShare?: () => void;
	/** The file this app is open to edit. */
	file?: Pick<OutputFile, "outputId" | "title" | "kind">;
	onShowResources: () => void;
	onWidgetFollowUp?: (message: string) => void;
}) {
	const sharesFile = Boolean(file);
	const d = useCanvasDoc({
		active,
		workspaceId,
		doc,
		gadgetViewOverride,
		sharesFile,
	});
	const {
		session,
		status,
		blocked,
		unsynced,
		unacknowledged,
		discarded,
		roomCanonical,
		recoveryRequired,
		replaceWithCanonical,
		gadgetDetail,
		detail,
		title,
		canonicalDoc,
		live,
		docText,
		draftError,
		gadgetView,
		setGadgetView,
		codeShown,
		setCodeShown,
		isRuntimeApp,
		appDrafts,
		codeHidden,
		effectiveGadgetView,
		showRuntimePreview,
		openingFile,
		openedRuntimePreview,
		gadgetViewOptions,
		translation,
		gadgetTheme,
		previewExecution,
		setPreviewExecution,
		setKeptChangesOver,
		keepingChanges,
		conflicted,
		failureMessage,
		onProposalMerged,
		proposalMergeBlockedReason,
		appDraftMergeBlockedReason,
		gadgetWidgetTarget,
		builtinManifest,
		builtinAppView,
		flushView,
	} = d;
	const operations = builtinManifest?.operations;
	const timing = useGadgetTiming(
		showRuntimePreview ? doc.id : null,
		operations?.some((op) => op.name === "readDocument")
			? "document"
			: operations?.some((op) => op.name === "readSheet")
				? "sheet"
				: operations?.some((op) => op.name === "readPresentation")
					? "slides"
					: builtinAppView
						? "builtin"
						: gadgetWidgetTarget
							? "widget"
							: isRuntimeApp
								? "app"
								: "unknown",
		gadgetDetail.isError ||
			(gadgetDetail.isSuccess && !gadgetDetail.data?.currentRevision),
	);
	// Published or discarded elsewhere, as from the chat's card: the review is
	// over, so the app comes back and not the code the review kept folded away.
	const reviewing = useRef(false);
	useEffect(() => {
		const decided =
			reviewing.current &&
			gadgetViewOverride === "source" &&
			appDrafts.length === 0;
		reviewing.current = codeHidden;
		if (decided) onAppDraftMerged?.();
	}, [codeHidden, gadgetViewOverride, appDrafts.length, onAppDraftMerged]);
	const gadgetActionsInSlot = !focusMode && actionsSlot ? actionsSlot : null;
	const documentStatusActions = (
		<CanvasDocStatusActions
			d={d}
			workspaceId={workspaceId}
			docId={doc.id}
			focusMode={focusMode}
			onFocusModeChange={onFocusModeChange}
			onShare={onShare}
			file={file}
		/>
	);

	return (
		<div
			className="canvas-document-shell grid min-w-0 content-start gap-0"
			data-canvas-flush={flushView ? "" : undefined}
			style={
				(gadgetWidgetTarget || isRuntimeApp || openingFile) &&
				effectiveGadgetView === "preview"
					? {
							display: "flex",
							flexDirection: "column",
							height: "100%",
							minHeight: 0,
						}
					: undefined
			}
		>
			{gadgetActionsInSlot ? (
				createPortal(documentStatusActions, gadgetActionsInSlot)
			) : (
				<OutputWorkshopCommandBar className="canvas-document-header">
					<OutputWorkshopIdentity className="canvas-document-identity">
						{title === undefined && detail.isPending ? (
							<Skeleton
								className="canvas-document-title h-5 w-40"
								role="status"
								aria-label="Loading document title"
							/>
						) : (
							<Text
								as="h2"
								role="body"
								tone="strong"
								weight="semibold"
								className="canvas-document-title m-0 truncate"
								title={title ?? "Document"}
							>
								{title ?? "Document"}
							</Text>
						)}
					</OutputWorkshopIdentity>
					{documentStatusActions}
				</OutputWorkshopCommandBar>
			)}
			{detail.isPending &&
				(openingFile ? (
					<EditorOpening
						workspaceId={workspaceId}
						colorMode={gadgetTheme.mode}
					/>
				) : (
					<LoadingArea label="Loading document" />
				))}
			{detail.isError && (
				<LoadError
					title="The document is unavailable"
					error={detail.error}
					onRetry={() => {
						void detail.refetch();
					}}
					retrying={detail.isFetching}
					help={
						orpcErrorReason(detail.error) === "output_source_access"
							? "This document uses restricted sources. Workspace access does not grant access to those sources. Ask the document owner for a version they can share with you."
							: undefined
					}
				/>
			)}
			{blocked && (
				<Alert variant="warning">
					<AlertTitle>Editing is paused</AlertTitle>
					<AlertDescription>{blocked.message}</AlertDescription>
				</Alert>
			)}
			{recoveryRequired && canonicalDoc && roomCanonical && (
				<CanvasDocumentRecovery
					draftText={docText}
					revision={canonicalDoc.revision}
					keptChanges={keepingChanges}
					disabled={!live || unacknowledged || unsynced}
					onReplace={replaceWithCanonical}
					onKeepChanges={() => setKeptChangesOver(canonicalDoc.revision)}
				/>
			)}
			{discarded > 0 && (
				<Alert variant="warning">
					<AlertTitle>Unsent edits were discarded</AlertTitle>
					<AlertDescription>
						The live draft was rebuilt from the room and edits that had not
						reached the server were lost. The document below is what every
						connected editor now sees.
					</AlertDescription>
				</Alert>
			)}
			{builtinAppView ? (
				<div className="grid min-w-0 gap-3" data-canvas-builtin-app>
					{gadgetViewOverride === undefined && (
						<SegmentedControl
							ariaLabel="App view"
							compact
							onValueChange={setGadgetView}
							options={GADGET_VIEW_OPTIONS}
							value={gadgetView}
						/>
					)}
					<GadgetTiming.Provider value={timing}>
						<Suspense fallback={<LoadingArea />}>
							<GadgetDrawn />
							<WorkspaceAppRenderer
								key={gadgetDetail.data?.currentRevision?.id}
								manifest={builtinManifest!}
								workspaceId={workspaceId}
								gadgetId={doc.id}
							/>
						</Suspense>
					</GadgetTiming.Provider>
				</div>
			) : session || isRuntimeApp ? (
				// A runtime app's live view, files and drafts come from its revision,
				// so they render before (or without) the editing room; only the
				// manifest editor needs the room.
				<div
					className={
						flushView ? "canvas-flush-body min-w-0" : "grid min-w-0 gap-3"
					}
					style={
						(gadgetWidgetTarget || isRuntimeApp) &&
						effectiveGadgetView === "preview"
							? {
									display: "flex",
									flexDirection: "column",
									flex: "1 1 0px",
									minHeight: 0,
								}
							: undefined
					}
				>
					{(gadgetWidgetTarget ||
						isRuntimeApp ||
						builtinManifest?.entry.trim().startsWith("tedix:app/")) &&
						gadgetViewOverride === undefined && (
							<SegmentedControl
								ariaLabel="App view"
								compact
								onValueChange={setGadgetView}
								options={gadgetViewOptions}
								value={effectiveGadgetView}
							/>
						)}
					{isRuntimeApp && effectiveGadgetView === "preview" && (
						<PendingAppEditBanner workspaceId={workspaceId} appId={doc.id} />
					)}
					{isRuntimeApp &&
						effectiveGadgetView === "preview" &&
						gadgetViewOverride !== undefined &&
						onOpenDrafts &&
						appDrafts.length > 0 && (
							<div
								className="canvas-drafts-banner"
								data-canvas-drafts-banner
								role="status"
							>
								<Text as="span" role="label">
									{appDrafts.length === 1
										? "1 change is waiting for your review."
										: `${appDrafts.length} changes are waiting for your review.`}
								</Text>
								<Button size="sm" variant="secondary" onClick={onOpenDrafts}>
									Review
								</Button>
							</div>
						)}
					{isRuntimeApp &&
					gadgetDetail.data?.currentRevision &&
					(showRuntimePreview || (sharesFile && openedRuntimePreview)) ? (
						<KeepAliveSlot
							id={`app:${workspaceId}:${gadgetDetail.data.gadget.id}`}
							// A file's editor closes with its tab, so nobody seems to be in it.
							keep={!sharesFile}
							data-canvas-gadget-preview
							data-canvas-runtime-app
							className={`canvas-runtime-app ${
								showRuntimePreview ? "flex min-h-0 flex-1 flex-col" : "hidden"
							}`}
						>
							<GadgetTiming.Provider value={timing}>
								<AppRuntimePreview
									key={gadgetDetail.data.gadget.id}
									workspaceId={workspaceId}
									gadget={gadgetDetail.data.gadget}
									revision={gadgetDetail.data.currentRevision}
									passage={showRuntimePreview ? passage : undefined}
									translation={translation.channel}
								/>
							</GadgetTiming.Provider>
						</KeepAliveSlot>
					) : null}
					{isRuntimeApp &&
					effectiveGadgetView === "preview" &&
					gadgetDetail.data?.currentRevision ? null : isRuntimeApp &&
					  effectiveGadgetView === "drafts" &&
					  gadgetDetail.data?.currentRevision ? (
						<AppRuntimeDrafts
							workspaceId={workspaceId}
							gadget={gadgetDetail.data.gadget}
							revision={gadgetDetail.data.currentRevision}
							drafts={appDrafts}
							mergeBlockedReason={appDraftMergeBlockedReason}
							onMerged={(revision) => {
								onProposalMerged(revision);
								setGadgetView("preview");
							}}
						/>
					) : gadgetWidgetTarget && effectiveGadgetView === "preview" ? (
						<Card
							data-canvas-gadget-preview
							size="sm"
							tone="raised"
							className="flex min-h-0 flex-1 flex-col"
						>
							<CardContent className="flex min-h-0 flex-1 flex-col gap-3">
								<div className="flex flex-wrap items-center gap-2">
									<Badge variant="secondary">Saved app</Badge>
									<Text as="span" role="label" tone="secondary">
										Save your changes to update the app.
									</Text>
								</div>
								<GadgetTiming.Provider value={timing}>
									<Suspense fallback={<LoadingArea />}>
										<WidgetFrame
											layout="fill"
											appSlug={gadgetWidgetTarget.appSlug}
											resourceUri={gadgetWidgetTarget.resourceUri}
											title={title ?? "Canvas App"}
											colorMode={gadgetTheme.mode}
											onFollowUp={onWidgetFollowUp}
											toolInput={previewExecution?.input ?? undefined}
											toolResult={
												previewExecution
													? gadgetExecutionToolResult(previewExecution)
													: undefined
											}
										/>
									</Suspense>
								</GadgetTiming.Provider>
							</CardContent>
						</Card>
					) : effectiveGadgetView === "runs" &&
					  builtinManifest?.entry.trim().startsWith("tedix:app/") &&
					  !gadgetDetail.data?.currentRevision?.manifest.skillSlug ? (
						<div className="canvas-flush-scroll">
							<WorkspaceAppRunsInfo
								manifest={builtinManifest!}
								onShowResources={onShowResources}
							/>
						</div>
					) : effectiveGadgetView === "runs" && doc.id ? (
						<CanvasGadgetExecutions
							key={`${workspaceId}:${doc.id}`}
							workspaceId={workspaceId}
							gadgetId={doc.id}
							exportDescriptors={
								gadgetDetail.data?.currentRevision?.manifest.exports ?? []
							}
							exportRevision={gadgetDetail.data?.currentRevision?.revision}
							operations={
								gadgetDetail.data?.currentRevision?.manifest.operations
							}
							onSelectedExecutionChange={setPreviewExecution}
						/>
					) : (
						<>
							{/* The host's Edit view: what is waiting for review sits
							    above the code it changes. */}
							{isRuntimeApp &&
								gadgetViewOverride === "source" &&
								appDrafts.length > 0 &&
								gadgetDetail.data?.currentRevision && (
									<div className="canvas-code-drafts">
										<AppRuntimeDrafts
											workspaceId={workspaceId}
											gadget={gadgetDetail.data.gadget}
											revision={gadgetDetail.data.currentRevision}
											drafts={appDrafts}
											mergeBlockedReason={appDraftMergeBlockedReason}
											onMerged={(revision) => {
												onProposalMerged(revision);
												onAppDraftMerged?.();
											}}
										/>
										{!codeShown && (
											<div className="flex flex-wrap items-center gap-2 pt-3">
												<Button
													size="sm"
													variant="secondary"
													onClick={() => setCodeShown(true)}
												>
													Show the app's code
												</Button>
												<Text as="span" role="label" tone="secondary">
													Only needed to edit the app by hand.
												</Text>
											</div>
										)}
									</div>
								)}
							<CanvasCodeWorkbench
								d={d}
								workspaceId={workspaceId}
								docId={doc.id}
								onAppDraftSaved={onAppDraftSaved}
							/>
						</>
					)}
				</div>
			) : !detail.isPending && !detail.isError ? (
				<LoadingArea className="h-64" label="Loading document" />
			) : null}
			{draftError && (
				<Alert variant="destructive">
					<AlertTitle>The draft could not be saved</AlertTitle>
					<AlertDescription>{draftError}</AlertDescription>
				</Alert>
			)}
			{conflicted && (
				<Alert variant="destructive">
					<AlertTitle>Someone saved a newer version</AlertTitle>
					<AlertDescription>
						Your changes were not saved and are still here.
					</AlertDescription>
				</Alert>
			)}
			{failureMessage && (
				<Alert variant="destructive">
					<AlertTitle>Save failed</AlertTitle>
					<AlertDescription>{failureMessage}</AlertDescription>
				</Alert>
			)}
			<CanvasProposals
				mergeBlockedReason={proposalMergeBlockedReason}
				workspaceId={workspaceId}
				documentType={doc.type}
				documentId={doc.id}
				exclude={isRuntimeApp ? isAppDraftProposal : undefined}
				onMerged={onProposalMerged}
			/>
		</div>
	);
}

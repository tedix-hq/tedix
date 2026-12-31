import type { QueryClient } from "@tanstack/react-query";
import { lazy } from "react";
import { EditorOpening } from "@/components/app-loading";
import { AppDataBrowser } from "@/components/app-data-browser";
import { AppOperationsList } from "@/components/app-operations-list";
import { AppReviewRounds } from "@/components/app-review-rounds";
import { CanvasProposals } from "@/components/canvas-proposals";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { WorkspaceChangeRecordsPanel } from "@/components/workspace-change-records-panel";
import {
	canvasDocKey,
	type CanvasWorkpieceMode,
	type CanvasWorkpieceSelection,
} from "@/lib/canvas-search";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import { WorkspaceConnectionsBody } from "./canvas-connections";

// These panels stay off the workspace route's first-paint chunk graph.
const CanvasRepositoryWorkpiece = lazy(async () => ({
	default: (await import("@/components/canvas-repository-workpiece"))
		.CanvasRepositoryWorkpiece,
}));

const CanvasOutputView = lazy(async () => ({
	default: (await import("@/components/canvas-output-view")).CanvasOutputView,
}));

export function CanvasStageWorkpiece({
	queryClient,
	workspaceId,
	selectedDoc,
	passage,
	page,
	workpieceMode,
	shownWorkpieceMode,
	selectedSavesAppState,
	selectedIsRuntimeApp,
	selectedGadgetName,
	opensInEditor,
	selectedMediaKind,
	onOpenEditor,
	focusMode,
	onFocusModeChange,
	onShare,
}: {
	queryClient: QueryClient;
	workspaceId: string;
	selectedDoc: CanvasWorkpieceSelection;
	passage?: string;
	page?: number;
	workpieceMode: CanvasWorkpieceMode;
	shownWorkpieceMode: CanvasWorkpieceMode;
	selectedSavesAppState: boolean;
	selectedIsRuntimeApp: boolean;
	selectedGadgetName: string | undefined;
	opensInEditor: boolean;
	selectedMediaKind: "audio" | "video" | "image" | "pdf" | undefined;
	onOpenEditor: (gadgetId: string) => void;
	focusMode: boolean;
	onFocusModeChange: (focused: boolean) => void;
	onShare: (() => void) | undefined;
}) {
	if (selectedDoc.type === "repository") {
		return (
			<CanvasRepositoryWorkpiece
				key={canvasDocKey(selectedDoc)}
				workspaceId={workspaceId}
				workItemId={selectedDoc.id}
				attemptId={selectedDoc.attemptId}
			/>
		);
	}

	if (workpieceMode === "connections") {
		return (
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
					gadgetId={selectedDoc.type === "gadget" ? selectedDoc.id : undefined}
				/>
			</div>
		);
	}

	if (shownWorkpieceMode === "data" && selectedDoc.type === "gadget") {
		return (
			<div className="canvas-secondary-view">
				<SectionHeader className="border-b border-kumo-line pb-4">
					<SectionHeading>
						<SectionTitle>Data</SectionTitle>
						<SectionDescription className="max-w-3xl">
							What this app saved. Only its owner and the people who can build
							it see this.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<AppDataBrowser
					key={selectedDoc.id}
					workspaceId={workspaceId}
					gadgetId={selectedDoc.id}
					appState={selectedSavesAppState}
					serverStorage={selectedIsRuntimeApp}
					title={selectedGadgetName ?? "This app"}
				/>
			</div>
		);
	}

	if (shownWorkpieceMode === "operations" && selectedDoc.type === "gadget") {
		return (
			<div className="canvas-secondary-view">
				<SectionHeader className="border-b border-kumo-line pb-4">
					<SectionHeading>
						<SectionTitle>Operations</SectionTitle>
						<SectionDescription className="max-w-3xl">
							What people and agents can do in this app. The app's author wrote
							these descriptions; Tedix does not check them.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<AppOperationsList
					key={selectedDoc.id}
					workspaceId={workspaceId}
					gadgetId={selectedDoc.id}
				/>
			</div>
		);
	}

	if (workpieceMode === "change-records") {
		return (
			<div className="canvas-secondary-view">
				<SectionHeader className="border-b border-kumo-line pb-4">
					<SectionHeading>
						<SectionTitle>Change records</SectionTitle>
						<SectionDescription className="max-w-3xl">
							What agents and apps changed in this workspace, for the days you
							choose.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<WorkspaceChangeRecordsPanel workspaceId={workspaceId} />
			</div>
		);
	}

	if (workpieceMode === "activity") {
		return (
			<div className="canvas-secondary-view">
				<SectionHeader className="border-b border-kumo-line pb-4">
					<SectionHeading>
						<SectionTitle id="canvas-proposals-title">
							Review changes
						</SectionTitle>
						<SectionDescription className="max-w-3xl">
							Check suggested edits, then approve and apply them. Your saved
							version stays unchanged until you apply a change.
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
										: outputDetailQueryOptions(selectedDoc.id).queryKey,
							});
						}}
						workspaceId={workspaceId}
					/>
				</PageSection>
				{selectedDoc.type === "gadget" && (
					<AppReviewRounds gadgetId={selectedDoc.id} />
				)}
			</div>
		);
	}

	if (opensInEditor) return <EditorOpening workspaceId={workspaceId} />;

	return selectedDoc.type === "output" ? (
		<CanvasOutputView
			key={canvasDocKey(selectedDoc)}
			workspaceId={workspaceId}
			outputId={selectedDoc.id}
			passage={passage}
			page={page}
			mediaKind={selectedMediaKind}
			onOpenEditor={onOpenEditor}
			focusMode={focusMode}
			onFocusModeChange={onFocusModeChange}
			onShare={onShare}
		/>
	) : null;
}

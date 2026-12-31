import { germanCopy } from "@/shared/os-copy-de";
import { useState } from "react";
import { DownloadSimple } from "@phosphor-icons/react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";
import { NewResourceMenu } from "./create-document-dialog";
import { OutputZipDialog } from "./output-zip-dialog";
import { useWorkspaceFileUploads } from "./workspace-file-upload";
import {
	WorkspaceOutputsList,
	type WorkspaceOutputsListProps,
} from "./workspace-outputs-list";
import "./workspace-outputs-panel.css";

export const WORKSPACE_OUTPUTS_PANEL_ID = "workspace-outputs-panel";

/**
 * The workspace's Files rail. It folds to icons beside the workbench and
 * appears full width as the Files tab on phones. The workbench owns queries,
 * the open tab, and URL changes.
 */
export function WorkspaceOutputsPanel({
	expanded,
	canAuthorWorkspace,
	workspaceId,
	onOfficeEditorCreated,
	...list
}: Omit<
	WorkspaceOutputsListProps,
	| "canRename"
	| "railed"
	| "emptyActions"
	| "uploadInProgress"
	| "newFolderRequest"
> & {
	expanded: boolean;
	canAuthorWorkspace: boolean;
	onOfficeEditorCreated?: (gadgetId: string) => void;
}) {
	const count = list.loading || list.error ? null : list.items.length;
	const upload = useWorkspaceFileUploads(
		canAuthorWorkspace ? (workspaceId ?? null) : null,
	);
	const uploadProgress = expanded && upload.progress;
	const uploading = expanded && upload.uploading;
	const showEmptyActions = count === 0 && !uploading;
	const [newFolderRequest, setNewFolderRequest] = useState(0);
	const [downloadOpen, setDownloadOpen] = useState(false);
	const newMenu = canAuthorWorkspace && workspaceId && (
		<NewResourceMenu
			variant={showEmptyActions ? "default" : "ghost"}
			workspaceId={workspaceId}
			onUpload={upload.pick}
			onUploadFolder={upload.pickFolder}
			onNewFolder={
				count ? () => setNewFolderRequest((request) => request + 1) : undefined
			}
			onCreated={(output) => list.onSelect({ type: "output", id: output.id })}
			onAppCreated={(gadget) => {
				if (onOfficeEditorCreated) onOfficeEditorCreated(gadget.id);
				else list.onSelect({ type: "gadget", id: gadget.id });
			}}
		/>
	);
	return (
		<aside
			{...upload.dropHandlers}
			aria-label="Workspace files"
			className="workspace-outputs-panel relative"
			data-expanded={expanded}
			id={WORKSPACE_OUTPUTS_PANEL_ID}
		>
			<header className="workspace-outputs-header">
				<h2 className="workspace-outputs-heading">
					{germanCopy("Files", "Dateien")}
					{count ? <Badge variant="secondary">{count}</Badge> : null}
				</h2>
				{expanded && (
					<div className="ml-auto flex items-center gap-1">
						{!showEmptyActions && newMenu}
						{workspaceId && count ? (
							<>
								<WithTooltip
									label={germanCopy(
										"Download workspace files",
										"Arbeitsbereich-Dateien herunterladen",
									)}
								>
									<Button
										aria-label={germanCopy(
											"Download workspace files",
											"Arbeitsbereich-Dateien herunterladen",
										)}
										size="icon-sm"
										variant="ghost"
										onClick={() => setDownloadOpen(true)}
									>
										<DownloadSimple aria-hidden size={16} />
									</Button>
								</WithTooltip>
								<OutputZipDialog
									open={downloadOpen}
									onOpenChange={setDownloadOpen}
									selection={{ workspaceId }}
								/>
							</>
						) : null}
					</div>
				)}
			</header>
			{canAuthorWorkspace && upload.picker}
			{uploadProgress}
			<WorkspaceOutputsList
				key={workspaceId}
				{...list}
				canRename={canAuthorWorkspace}
				railed={!expanded}
				workspaceId={workspaceId}
				newFolderRequest={newFolderRequest}
				uploadInProgress={uploading}
				emptyActions={
					expanded && newMenu ? (
						<div className="flex flex-wrap justify-center gap-2">
							{newMenu}
							<Button size="sm" variant="outline" onClick={upload.pick}>
								Upload
							</Button>
						</div>
					) : undefined
				}
			/>
			{upload.dropOverlay}
		</aside>
	);
}

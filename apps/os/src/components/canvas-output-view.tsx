import "./output-views.css";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { WorkspaceFileMediaKind } from "@tedix/api-contract/schemas/workspace-files";
import { ArrowsIn } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { CanvasOutputTitle } from "@/components/canvas-output-title";
import { CanvasProposals } from "@/components/canvas-proposals";
import { OutputExportButtons } from "@/components/output-export-buttons";
import { ItemShareButton } from "@/components/item-share-button";
import { FileOutputView } from "@/components/file-output-view";
import { SavedOutputContentView } from "@/components/saved-output-content";
import { outputWorkshopKindLabel } from "@/components/output-workshop";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import {
	attachOutputEditor,
	outputEditorKind,
} from "@/lib/output-editor-attach";
import { LoadingArea } from "@/components/loading-area";
import { outputPassageIndex } from "@/lib/output-passage";
import { CopyFileVersionLink } from "@/components/sheet-source-file-view";

/**
 * An output opened in a Workspace by someone who cannot attach its editor
 * app, or whose editor could not be attached. Doc, Sheet and Slides are
 * edited only in their workspace gadget, so this view reads the saved
 * version and offers to attach the editor.
 */
export function CanvasOutputView({
	workspaceId,
	outputId,
	passage,
	page,
	mediaKind,
	onOpenEditor,
	focusMode = false,
	onFocusModeChange,
	onShare,
}: {
	workspaceId: string;
	outputId: string;
	passage?: string;
	/** The page a PDF opens at. */
	page?: number;
	mediaKind?: WorkspaceFileMediaKind;
	onOpenEditor: (gadgetId: string) => void;
	focusMode?: boolean;
	/** Focus mode hides the top bar, so leaving it lives here. */
	onFocusModeChange?: (focused: boolean) => void;
	onShare?: () => void;
}) {
	const queryClient = useQueryClient();
	const detail = useQuery(outputDetailQueryOptions(outputId));
	const install = useMutation({
		mutationFn: (kind: "document" | "sheet" | "presentation") =>
			attachOutputEditor(queryClient, workspaceId, outputId, kind),
	});
	if (detail.isError)
		return (
			<Alert variant="warning">
				<AlertTitle>This output did not load</AlertTitle>
				<AlertDescription>
					Check your access to this workspace, then try again.
				</AlertDescription>
				<Button size="sm" variant="secondary" onClick={() => detail.refetch()}>
					Try again
				</Button>
			</Alert>
		);
	if (!detail.data)
		return (
			<LoadingArea
				className="h-64"
				label={mediaKind ? "Loading file" : "Loading document"}
			/>
		);
	const { output, currentRevision } = detail.data;
	if (output.workspaceId !== workspaceId || output.status === "archived")
		return (
			<Alert variant="warning">
				<AlertTitle>This output is unavailable in this workspace</AlertTitle>
			</Alert>
		);
	const content = currentRevision.content;
	if (content.kind === "document" && content.file) {
		return (
			<section
				aria-label={output.title}
				className="mx-auto w-full max-w-5xl p-4"
			>
				<div className="mb-3 flex justify-end gap-2">
					<CopyFileVersionLink
						outputId={output.id}
						revision={currentRevision.revision}
					/>
					{onShare && (
						<ItemShareButton type="output" id={output.id} onClick={onShare} />
					)}
					{focusMode && onFocusModeChange && (
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label="Exit focus"
							onClick={() => onFocusModeChange(false)}
						>
							<ArrowsIn size={16} />
						</Button>
					)}
				</div>
				<FileOutputView
					{...content.file}
					page={page}
					fileVersion={{ outputId, revision: currentRevision.revision }}
				/>
			</section>
		);
	}
	const editorKind = outputEditorKind(detail.data);
	const kind = output.kind;
	const openEditor = async () => {
		if (!editorKind) return;
		onOpenEditor(await install.mutateAsync(editorKind));
	};
	return (
		<div className="grid gap-3" data-canvas-output-view="">
			<div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
				<div className="grid min-w-0 gap-1">
					<CanvasOutputTitle outputId={output.id} title={output.title} />
					<Text role="body" tone="secondary">
						{outputWorkshopKindLabel(mediaKind ?? kind)} · Version{" "}
						{currentRevision.revision}
					</Text>
				</div>
				<div className="flex items-center gap-2">
					<OutputExportButtons
						key={currentRevision.id}
						workspaceId={workspaceId}
						revision={currentRevision.revision}
						outputId={output.id}
						title={output.title}
						kind={kind}
						content={currentRevision.content}
						compact
					/>
					{onShare && (
						<ItemShareButton type="output" id={output.id} onClick={onShare} />
					)}
					{focusMode && onFocusModeChange && (
						<WithTooltip label="Exit focus">
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label="Exit focus"
								onClick={() => onFocusModeChange(false)}
							>
								<ArrowsIn size={16} />
								<span className="sr-only">Exit focus</span>
							</Button>
						</WithTooltip>
					)}
				</div>
			</div>
			{editorKind && (
				<Alert className="mx-4 w-auto">
					<AlertTitle>To make changes, open it in its editor</AlertTitle>
					<AlertDescription>
						The editor is an app in this workspace. The file and its version
						history stay where they are.
					</AlertDescription>
					<Button
						loading={install.isPending}
						size="sm"
						onClick={() => void openEditor().catch(() => undefined)}
						disabled={install.isPending}
					>
						Open in editor
					</Button>
					{install.isError && (
						<Text role="body" tone="error">
							The editor could not be attached. You may need build access to
							this workspace.
						</Text>
					)}
				</Alert>
			)}
			<section aria-label="Saved version (read-only)">
				<SavedOutputContentView
					outputId={currentRevision.outputId}
					content={currentRevision.content}
					passageIndex={outputPassageIndex(
						passage,
						outputId,
						currentRevision.revision,
					)}
				/>
			</section>
			<CanvasProposals
				workspaceId={workspaceId}
				documentType="output"
				documentId={outputId}
				onMerged={() => {
					void queryClient.invalidateQueries({
						queryKey: outputDetailQueryOptions(outputId).queryKey,
					});
				}}
			/>
		</div>
	);
}

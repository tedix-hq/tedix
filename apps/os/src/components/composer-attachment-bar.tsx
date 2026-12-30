import { Paperclip } from "@phosphor-icons/react";
import type { ComposerField } from "./composer-input-controls";
import { type RefObject, useRef } from "react";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";
import { WorkspaceChatResources } from "./workspace-chat-resources";
import { WorkspaceChatComposerFiles } from "./workspace-chat-attach";
import type { useComposerAttachments } from "./composer-attachments";

type Attachments = Pick<
	ReturnType<typeof useComposerAttachments>,
	"selected" | "uploads" | "removeFile" | "addFile"
>;

export function ComposerAttachmentBar({
	workspaceId,
	attachments: { selected, uploads, removeFile },
}: {
	workspaceId: string;
	attachments: Attachments;
}) {
	return (
		<WorkspaceChatComposerFiles
			workspaceId={workspaceId}
			files={selected}
			uploads={uploads.uploads}
			notice={uploads.notice}
			onRemove={removeFile}
			onRemoveUpload={uploads.remove}
		/>
	);
}

export function ComposerAttachmentPicker({
	workspaceId,
	onBrowseResources,
	textarea,
	attachments: { selected, uploads, addFile, removeFile },
	disabledReason,
	onPrepareBackgroundTask,
}: {
	workspaceId: string;
	attachments: Attachments;
	onBrowseResources?: () => void;
	textarea: RefObject<ComposerField | null>;
	disabledReason: string | null;
	onPrepareBackgroundTask?: () => void;
}) {
	return (
		<WorkspaceChatResources
			workspaceId={workspaceId}
			onBrowseResources={onBrowseResources}
			messageBox={textarea}
			selectedIds={selected.map((file) => file.outputId)}
			onUploadFiles={uploads.addFiles}
			onSelect={addFile}
			onRemove={removeFile}
			notice={uploads.notice}
			disabled={disabledReason !== null}
			onPrepareBackgroundTask={onPrepareBackgroundTask}
		/>
	);
}

export function AttachFilesButton({
	disabled,
	onFiles,
}: {
	disabled: boolean;
	onFiles: (files: File[]) => void;
}) {
	const picker = useRef<HTMLInputElement>(null);
	return (
		<>
			<input
				ref={picker}
				type="file"
				multiple
				hidden
				disabled={disabled}
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					event.currentTarget.value = "";
					onFiles(files);
				}}
			/>
			<WithTooltip label="Attach files">
				<Button
					aria-label="Attach files"
					className="text-kumo-subtle"
					disabled={disabled}
					onClick={() => picker.current?.click()}
					size="icon-sm"
					type="button"
					variant="ghost"
				>
					<Paperclip aria-hidden size={16} />
				</Button>
			</WithTooltip>
		</>
	);
}

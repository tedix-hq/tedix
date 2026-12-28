import { Paperclip } from "@phosphor-icons/react";
import type { ComposerField } from "./composer-input-controls";
import { type RefObject, useRef } from "react";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";
import { WorkspaceChatResources } from "./workspace-chat-resources";
import {
	CHAT_FILE_LIMIT,
	WorkspaceChatComposerFiles,
} from "./workspace-chat-attach";
import type { useComposerAttachments } from "./composer-attachments";
import { attachmentLimitNotice } from "./workspace-chat-upload-hooks";

type Attachments = Pick<
	ReturnType<typeof useComposerAttachments>,
	"selected" | "uploads" | "setSelected"
>;

export function ComposerAttachmentBar({
	workspaceId,
	attachments: { selected, uploads, setSelected },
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
			onRemove={(outputId) => {
				uploads.setNotice(null);
				setSelected((files) =>
					files.filter((item) => item.outputId !== outputId),
				);
			}}
			onRemoveUpload={uploads.remove}
		/>
	);
}

export function ComposerAttachmentPicker({
	workspaceId,
	onBrowseResources,
	textarea,
	attachments: { selected, uploads, setSelected },
	disabledReason,
}: {
	workspaceId: string;
	attachments: Attachments;
	onBrowseResources?: () => void;
	textarea: RefObject<ComposerField | null>;
	disabledReason: string | null;
}) {
	return onBrowseResources ? (
		<WorkspaceChatResources
			workspaceId={workspaceId}
			onBrowseResources={onBrowseResources}
			messageBox={textarea}
			selectedIds={selected.map((file) => file.outputId)}
			onUploadFiles={uploads.addFiles}
			onSelect={(file) =>
				setSelected((files) => {
					if (files.some((item) => item.outputId === file.outputId))
						return files;
					if (files.length >= CHAT_FILE_LIMIT || uploads.room() === 0) {
						uploads.setNotice(attachmentLimitNotice([file.title]));
						return files;
					}
					uploads.setNotice(null);
					return [...files, file];
				})
			}
		/>
	) : (
		<AttachFilesButton
			disabled={disabledReason !== null}
			onFiles={uploads.addFiles}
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

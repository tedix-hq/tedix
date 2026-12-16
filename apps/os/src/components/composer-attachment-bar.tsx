import { Paperclip } from "@phosphor-icons/react";
import { type RefObject, useRef } from "react";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";
import { WorkspaceChatResources } from "./workspace-chat-resources";
import { WorkspaceChatComposerFiles } from "./workspace-chat-attach";
import type { useComposerAttachments } from "./composer-attachments";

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
			onRemove={(outputId) =>
				setSelected((files) =>
					files.filter((item) => item.outputId !== outputId),
				)
			}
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
	textarea: RefObject<HTMLTextAreaElement | null>;
	disabledReason: string | null;
}) {
	const attachmentPicker = useRef<HTMLInputElement>(null);
	return onBrowseResources ? (
		<WorkspaceChatResources
			workspaceId={workspaceId}
			onBrowseResources={onBrowseResources}
			messageBox={textarea}
			selectedIds={selected.map((file) => file.outputId)}
			onUploadFiles={uploads.addFiles}
			onSelect={(file) =>
				setSelected((files) =>
					files.some((item) => item.outputId === file.outputId) ||
					files.length >= 5
						? files
						: [...files, file],
				)
			}
		/>
	) : (
		<>
			<input
				ref={attachmentPicker}
				type="file"
				multiple
				hidden
				disabled={disabledReason !== null}
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					event.currentTarget.value = "";
					uploads.addFiles(files);
				}}
			/>
			<WithTooltip label="Attach files">
				<Button
					aria-label="Attach files"
					className="text-kumo-subtle"
					disabled={disabledReason !== null}
					onClick={() => attachmentPicker.current?.click()}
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

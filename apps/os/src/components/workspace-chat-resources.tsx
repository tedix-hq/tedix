import { FileText, Plus, UploadSimple } from "@phosphor-icons/react";
import { useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { canvasOutputsQueryOptions } from "@/lib/query-options/workspaces";
import { LoadingArea } from "@/components/loading-area";
import { Text } from "@/components/kumo/text";
import { Button } from "@/components/kumo/button";
import {
	PopoverContent,
	PopoverDescription,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { CHAT_FILE_LIMIT } from "./workspace-chat-attach";

/** Workspace resources remain subject to their existing access rules. */
export function WorkspaceChatResources({
	workspaceId,
	onBrowseResources,
	onSelect,
	onUploadFiles,
	selectedIds,
	messageBox,
}: {
	workspaceId: string;
	onBrowseResources: () => void;
	onSelect: (file: { outputId: string; title: string }) => void;
	onUploadFiles: (files: File[]) => void;
	selectedIds: string[];
	/** Typing continues here once a file is added or the panel closes. */
	messageBox?: RefObject<HTMLTextAreaElement | null>;
}) {
	const [open, setOpen] = useState(false);
	const picker = useRef<HTMLInputElement>(null);
	const outputs = useQuery({
		...canvasOutputsQueryOptions(workspaceId),
		enabled: open,
	});
	const activeFiles = (outputs.data?.items ?? []).filter(
		(file) => file.status === "active",
	);
	return (
		<PopoverRoot open={open} onOpenChange={setOpen}>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Button aria-label="Add files" size="icon-sm" variant="ghost" />
							}
						/>
					}
				>
					<Plus aria-hidden />
				</TooltipTrigger>
				<TooltipContent>Add files</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="start"
				side="top"
				className="grid w-72 gap-3 p-4"
				finalFocus={messageBox}
			>
				<PopoverTitle>Add to your message</PopoverTitle>
				<PopoverDescription>
					Add up to {CHAT_FILE_LIMIT} files per message. Uploads are saved in
					this workspace chat.
				</PopoverDescription>
				{outputs.isError ? (
					<div className="flex items-center justify-between gap-2">
						<Text role="caption" tone="error">
							Files could not be loaded.
						</Text>
						<Button
							size="sm"
							variant="ghost"
							disabled={outputs.isFetching}
							onClick={() => void outputs.refetch()}
						>
							Try again
						</Button>
					</div>
				) : outputs.isPending ? (
					<LoadingArea className="h-16" size="base" label="Loading files" />
				) : (
					<div
						className="grid max-h-48 grid-cols-[minmax(0,1fr)] gap-1 overflow-y-auto"
						data-focus-ring="inset"
						aria-label="Select message files"
					>
						{activeFiles.map((file) => (
							<Button
								key={file.id}
								className="w-full min-w-0 justify-start"
								title={file.title}
								size="sm"
								variant="ghost"
								disabled={selectedIds.includes(file.id)}
								onClick={() => {
									onSelect({ outputId: file.id, title: file.title });
									setOpen(false);
								}}
							>
								<FileText aria-hidden size={14} className="shrink-0" />
								<span className="min-w-0 truncate">{file.title}</span>
							</Button>
						))}
						{activeFiles.length === 0 ? (
							<Text role="caption">No files to select.</Text>
						) : null}
					</div>
				)}
				<input
					ref={picker}
					type="file"
					multiple
					className="hidden"
					aria-label="Choose files"
					onChange={(event) => {
						const files = Array.from(event.currentTarget.files ?? []);
						event.currentTarget.value = "";
						if (files.length === 0) return;
						onUploadFiles(files);
						setOpen(false);
					}}
				/>
				<Button
					onClick={() => picker.current?.click()}
					size="sm"
					variant="outline"
					disabled={selectedIds.length >= CHAT_FILE_LIMIT}
					icon={<UploadSimple size={14} aria-hidden />}
				>
					Upload files
				</Button>
				<Button
					onClick={() => {
						setOpen(false);
						onBrowseResources();
					}}
					size="sm"
					variant="outline"
				>
					Browse all files
				</Button>
			</PopoverContent>
		</PopoverRoot>
	);
}

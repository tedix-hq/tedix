import { germanCopy } from "@/shared/os-copy-de";
import {
	CheckSquare,
	GitBranch,
	Plus,
	Square,
	UploadSimple,
} from "@phosphor-icons/react";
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
import { SearchInput } from "@/components/kumo/search-input";
import { fileIcon } from "./output-workshop";
import { CHAT_FILE_LIMIT } from "./workspace-chat-attach";

/** More than the box shows at once gets a search field. */
const SEARCHABLE_FILES = 8;

/** Workspace resources remain subject to their existing access rules. */
export function WorkspaceChatResources({
	workspaceId,
	onBrowseResources,
	onSelect,
	onRemove,
	notice,
	onUploadFiles,
	selectedIds,
	messageBox,
	disabled,
	onPrepareBackgroundTask,
}: {
	workspaceId: string;
	onBrowseResources?: () => void;
	onSelect: (file: { outputId: string; title: string }) => void;
	onRemove: (outputId: string) => void;
	notice: string | null;
	onUploadFiles: (files: File[]) => void;
	selectedIds: string[];
	/** Typing continues here once a file is added or the panel closes. */
	messageBox?: RefObject<HTMLElement | null>;
	disabled?: boolean;
	onPrepareBackgroundTask?: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [multiple, setMultiple] = useState(false);
	const picker = useRef<HTMLInputElement>(null);
	const outputs = useQuery({
		...canvasOutputsQueryOptions(workspaceId),
		enabled: open && Boolean(onBrowseResources),
	});
	const activeFiles = (outputs.data?.items ?? []).filter(
		(file) => file.status === "active",
	);
	const [query, setQuery] = useState("");
	const searchable = activeFiles.length > SEARCHABLE_FILES;
	const words = searchable
		? query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
		: [];
	const shownFiles = activeFiles.filter((file) => {
		const title = file.title.toLocaleLowerCase();
		return words.every((word) => title.includes(word));
	});
	return (
		<PopoverRoot
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					setQuery("");
					setMultiple(false);
				}
			}}
		>
			<Tooltip>
				<TooltipTrigger
					render={
						<PopoverTrigger
							render={
								<Button
									aria-label={germanCopy(
										"Add to your message",
										"Zur Nachricht hinzufügen",
									)}
									disabled={disabled}
									size="icon-sm"
									variant="ghost"
								/>
							}
						/>
					}
				>
					<Plus aria-hidden />
				</TooltipTrigger>
				<TooltipContent>
					{germanCopy("Add to your message", "Zur Nachricht hinzufügen")}
				</TooltipContent>
			</Tooltip>
			<PopoverContent
				align="start"
				side="top"
				className="grid w-72 grid-cols-[minmax(0,1fr)] gap-3 p-4"
				finalFocus={messageBox}
			>
				<PopoverTitle>
					{germanCopy("Add to your message", "Zur Nachricht hinzufügen")}
				</PopoverTitle>
				<PopoverDescription>
					{germanCopy(
						`Add up to ${CHAT_FILE_LIMIT} files per message. Uploads are saved in this workspace chat.`,
						`Du kannst bis zu ${CHAT_FILE_LIMIT} Dateien pro Nachricht hinzufügen. Hochgeladene Dateien bleiben in diesem Chat gespeichert.`,
					)}
				</PopoverDescription>
				{onBrowseResources && (multiple || activeFiles.length > 0) ? (
					<div className="flex items-center justify-between gap-2">
						<Text role="caption" aria-live="polite">
							{selectedIds.length} {germanCopy("attached", "angehängt")}
						</Text>
						<Button
							size="sm"
							variant={multiple ? undefined : "outline"}
							onClick={() => (multiple ? setOpen(false) : setMultiple(true))}
						>
							{multiple
								? germanCopy("Done", "Fertig")
								: germanCopy("Select multiple", "Mehrere auswählen")}
						</Button>
					</div>
				) : null}
				{multiple && notice ? (
					<Text role="caption" tone="error" className="wrap-anywhere">
						{notice}
					</Text>
				) : null}
				{!onBrowseResources ? null : outputs.isError ? (
					<div className="flex items-center justify-between gap-2">
						<Text role="caption" tone="error">
							{germanCopy(
								"Files could not be loaded.",
								"Dateien konnten nicht geladen werden.",
							)}
						</Text>
						<Button
							size="sm"
							variant="ghost"
							disabled={outputs.isFetching}
							onClick={() => void outputs.refetch()}
						>
							{germanCopy("Try again", "Erneut versuchen")}
						</Button>
					</div>
				) : outputs.isPending ? (
					<LoadingArea
						className="h-16"
						size="base"
						label={germanCopy("Loading files", "Dateien werden geladen")}
					/>
				) : (
					<>
						{searchable ? (
							<SearchInput
								aria-label={germanCopy("Search files", "Dateien suchen")}
								placeholder={germanCopy("Search files", "Dateien suchen")}
								value={query}
								onChange={(event) => setQuery(event.target.value)}
							/>
						) : null}
						<div
							className="grid max-h-48 grid-cols-[minmax(0,1fr)] gap-1 overflow-y-auto"
							data-focus-ring="inset"
							aria-label={germanCopy(
								"Select message files",
								"Dateien für die Nachricht auswählen",
							)}
						>
							{shownFiles.map((file) => {
								const attached = selectedIds.includes(file.id);
								const Icon = multiple
									? attached
										? CheckSquare
										: Square
									: fileIcon(file.title, file.kind);
								return (
									<Button
										key={file.id}
										className="w-full min-w-0 justify-start pointer-coarse:min-h-11"
										title={file.title}
										size="sm"
										variant="ghost"
										role={multiple ? "checkbox" : undefined}
										aria-checked={multiple ? attached : undefined}
										disabled={!multiple && attached}
										onClick={() => {
											if (attached) onRemove(file.id);
											else onSelect({ outputId: file.id, title: file.title });
											if (!multiple) setOpen(false);
										}}
									>
										<Icon
											aria-hidden
											size={multiple ? 18 : 14}
											className="shrink-0"
										/>
										<span className="min-w-0 truncate">{file.title}</span>
									</Button>
								);
							})}
							{shownFiles.length === 0 ? (
								<Text role="caption">
									{activeFiles.length === 0
										? germanCopy(
												"No files to select.",
												"Keine Dateien zur Auswahl.",
											)
										: germanCopy(
												"No matching files.",
												"Keine passenden Dateien.",
											)}
								</Text>
							) : null}
						</div>
					</>
				)}
				<input
					ref={picker}
					type="file"
					multiple
					className="hidden"
					aria-label={germanCopy("Choose files", "Dateien auswählen")}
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
					{germanCopy("Upload files", "Dateien hochladen")}
				</Button>
				{onBrowseResources && (
					<Button
						onClick={() => {
							setOpen(false);
							onBrowseResources();
						}}
						size="sm"
						variant="outline"
					>
						{germanCopy("Browse all files", "Alle Dateien durchsuchen")}
					</Button>
				)}
				<Button
					onClick={() => {
						setOpen(false);
						onPrepareBackgroundTask?.();
					}}
					size="sm"
					variant="outline"
					disabled={!onPrepareBackgroundTask}
					icon={<GitBranch size={14} aria-hidden />}
				>
					Prepare a background task
				</Button>
			</PopoverContent>
		</PopoverRoot>
	);
}

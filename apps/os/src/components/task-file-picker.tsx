import { Paperclip, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { IMAGE_MIME_TYPES } from "@/components/workspace-file-preview";
import { formatBytes } from "@/lib/format";
import type {
	PickedTaskFile,
	PickedTaskFiles,
} from "@/lib/use-picked-task-files";
import { WAITING_FOR_CONNECTION } from "@/lib/workspace-file-upload";
import { germanCopy } from "@/shared/os-copy-de";

/** On a phone the system sheet also offers the camera and the photo library. */
export function AddTaskFilesButton({
	disabled,
	loading,
	onFiles,
}: {
	disabled?: boolean;
	loading?: boolean;
	onFiles: (files: File[]) => void;
}) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<>
			<input
				ref={input}
				type="file"
				multiple
				hidden
				disabled={disabled}
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					// The same file can be chosen again after it was taken off.
					event.currentTarget.value = "";
					if (files.length) onFiles(files);
				}}
			/>
			<Button
				type="button"
				variant="outline"
				className="justify-self-start pointer-coarse:min-h-11"
				disabled={disabled}
				loading={loading}
				icon={<Paperclip aria-hidden />}
				onClick={() => input.current?.click()}
			>
				{germanCopy("Add photos or files", "Fotos oder Dateien hinzufügen")}
			</Button>
		</>
	);
}

/** The files chosen for a task or comment that is not saved yet. */
export function TaskFilePicker({
	files,
	disabled,
	className,
}: {
	files: PickedTaskFiles;
	disabled?: boolean;
	className?: string;
}) {
	return (
		<div className={`grid min-w-0 gap-2 ${className ?? ""}`}>
			{files.picked.length ? (
				<ul
					aria-label={germanCopy("Files to add", "Dateien zum Hinzufügen")}
					className="m-0 grid list-none gap-2 p-0"
				>
					{files.picked.map((row) => (
						<li key={row.id} className="flex min-w-0 items-center gap-3">
							<PickedThumbnail file={row.file} />
							<div className="grid min-w-0 flex-1">
								<Text as="span" className="truncate">
									{row.file.name}
								</Text>
								<Text
									as="span"
									role="caption"
									tone={row.error ? "error" : "secondary"}
									{...(row.error ? { "aria-live": "polite" } : {})}
								>
									{pickedStatus(row)}
								</Text>
							</div>
							<Button
								type="button"
								size="icon-sm"
								variant="ghost"
								className="shrink-0 pointer-coarse:size-11"
								aria-label={germanCopy(
									`Remove ${row.file.name}`,
									`${row.file.name} entfernen`,
								)}
								disabled={disabled}
								onClick={() => files.remove(row.id)}
							>
								<X aria-hidden />
							</Button>
						</li>
					))}
				</ul>
			) : null}
			<AddTaskFilesButton disabled={disabled} onFiles={files.add} />
			{files.notice ? (
				<Text role="label" tone="error" aria-live="polite">
					{files.notice}
				</Text>
			) : null}
		</div>
	);
}

function pickedStatus({ file, progress, waiting, error }: PickedTaskFile) {
	if (error) return error;
	if (waiting) return WAITING_FOR_CONNECTION;
	if (progress === undefined) return formatBytes(file.size);
	return progress < 100
		? germanCopy(`Uploading ${progress}%`, `Wird hochgeladen: ${progress} %`)
		: germanCopy("Uploaded", "Hochgeladen");
}

function PickedThumbnail({ file }: { file: File }) {
	const [url, setUrl] = useState<string>();
	const image = IMAGE_MIME_TYPES.includes(file.type);
	useEffect(() => {
		if (!image) return;
		const made = URL.createObjectURL(file);
		setUrl(made);
		return () => URL.revokeObjectURL(made);
	}, [file, image]);
	return url ? (
		<img
			src={url}
			alt=""
			className="size-12 shrink-0 rounded-md object-cover"
		/>
	) : (
		<span className="grid size-12 shrink-0 place-items-center rounded-md bg-kumo-tint">
			<Paperclip aria-hidden size={20} />
		</span>
	);
}

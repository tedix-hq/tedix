import { useState, type DragEvent } from "react";

type FileDrag = DragEvent<HTMLElement>;

function carriesFiles({ dataTransfer }: FileDrag) {
	return (
		dataTransfer.types.includes("Files") ||
		Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
	);
}

/** Marks a smaller drop target inside another one, such as a chat's row. */
export const FILE_DROP_ROW = "data-file-drop-row";

/** The drag is over a row that takes the files itself. */
function overInnerRow({ target, currentTarget }: FileDrag) {
	const row =
		target instanceof Element ? target.closest(`[${FILE_DROP_ROW}]`) : null;
	return row !== null && row !== currentTarget && currentTarget.contains(row);
}

async function filesInEntry(entry: FileSystemEntry): Promise<File[]> {
	const unreadable = () => new Error(`Could not read ${entry.fullPath}.`);
	if (entry.isFile) {
		return new Promise<File[]>((resolve, reject) => {
			(entry as FileSystemFileEntry).file(
				(file) => resolve([file]),
				() => reject(unreadable()),
			);
		});
	}
	if (!entry.isDirectory) return [];
	const reader = (entry as FileSystemDirectoryEntry).createReader();
	const files: File[] = [];
	// Browsers can return a directory in several batches.
	for (;;) {
		const entries = await new Promise<FileSystemEntry[]>((resolve, reject) => {
			reader.readEntries(resolve, () => reject(unreadable()));
		});
		if (!entries.length) return files;
		for (const child of entries) files.push(...(await filesInEntry(child)));
	}
}

// Capture the entries and files while the drop grants access to DataTransfer.
async function droppedFiles(transfer: DataTransfer) {
	const items = Array.from(transfer.items ?? []).filter(
		(item) => item.kind === "file",
	);
	if (!items.length) return Array.from(transfer.files);
	const dropped = items.map((item, index) => {
		const entry = item.webkitGetAsEntry?.();
		return entry?.isDirectory
			? entry
			: (item.getAsFile() ?? transfer.files[index] ?? entry);
	});
	const files: File[] = [];
	for (const item of dropped) {
		if (item instanceof File) files.push(item);
		else if (item) files.push(...(await filesInEntry(item)));
	}
	return files;
}

export function useChatFileDrop(
	enabled: () => boolean,
	add: (files: Promise<File[]>) => void,
) {
	const [active, setActive] = useState(false);
	const reset = () => setActive(false);
	const over = (event: FileDrag) => {
		if (!enabled() || !carriesFiles(event)) return;
		if (overInnerRow(event)) return reset();
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
		setActive(true);
	};
	return {
		active,
		reset,
		dropHandlers: {
			onDragEnterCapture: over,
			onDragOverCapture: over,
			onDragLeaveCapture(event: FileDrag) {
				if (
					event.relatedTarget instanceof Node &&
					event.currentTarget.contains(event.relatedTarget)
				)
					return;
				reset();
			},
			onDragEndCapture: reset,
			onDropCapture(event: FileDrag) {
				if (!enabled() || !carriesFiles(event) || overInnerRow(event)) return;
				event.preventDefault();
				event.stopPropagation();
				reset();
				add(droppedFiles(event.dataTransfer));
			},
		},
	};
}

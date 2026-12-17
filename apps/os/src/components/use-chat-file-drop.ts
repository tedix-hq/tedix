import { useState, type DragEvent } from "react";

type FileDrag = DragEvent<HTMLDivElement>;

function carriesFiles({ dataTransfer }: FileDrag) {
	return (
		dataTransfer.types.includes("Files") ||
		Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
	);
}

// Read the native items synchronously while the drop grants access. Some
// desktop drags expose items without populating FileList.
function droppedFiles(transfer: DataTransfer) {
	const items = Array.from(transfer.items ?? []).filter(
		(item) => item.kind === "file",
	);
	if (!items.length) return Array.from(transfer.files);
	return items.flatMap((item, index) => {
		if (item.webkitGetAsEntry?.()?.isDirectory) return [];
		const file = item.getAsFile() ?? transfer.files[index];
		return file ? [file] : [];
	});
}

export function useChatFileDrop(
	enabled: () => boolean,
	full: () => boolean,
	add: (files: File[]) => void,
) {
	const [active, setActive] = useState(false);
	const reset = () => setActive(false);
	const over = (event: FileDrag) => {
		if (!enabled() || !carriesFiles(event)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = full() ? "none" : "copy";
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
				if (!enabled() || !carriesFiles(event)) return;
				event.preventDefault();
				event.stopPropagation();
				reset();
				add(droppedFiles(event.dataTransfer));
			},
		},
	};
}

import { normalizeFolderInput } from "@/components/output-folder-helpers";

/** A file and the folder it goes to; none is the workspace's top level. */
export type FolderFile = { file: File; folderPath?: string };

/** Files a computer keeps in folders for itself. */
const SYSTEM_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export function isFolderSystemFile(name: string, folders: string[]) {
	return (
		SYSTEM_FILES.has(name) ||
		[name, ...folders].some((part) => part.startsWith("."))
	);
}

function placed(file: File, path: string): FolderFile[] {
	const parts = path.split("/").filter(Boolean);
	if (isFolderSystemFile(file.name, parts.slice(0, -1))) return [];
	const folder = normalizeFolderInput(
		parts
			.slice(0, -1)
			.filter((part) => part !== "..")
			.join("/")
			.normalize("NFC"),
	);
	return [{ file, ...(folder ? { folderPath: folder } : {}) }];
}

/** Files from a picker; a chosen folder gives each one its path. */
export function pickedFolderFiles(files: Iterable<File>): FolderFile[] {
	return Array.from(files).flatMap((file) =>
		file.webkitRelativePath
			? placed(file, file.webkitRelativePath)
			: [{ file }],
	);
}

async function filesIn(entry: FileSystemEntry): Promise<FolderFile[]> {
	if (entry.isFile) {
		const file = await new Promise<File>((resolve, reject) =>
			(entry as FileSystemFileEntry).file(resolve, reject),
		);
		return placed(file, entry.fullPath);
	}
	const reader = (entry as FileSystemDirectoryEntry).createReader();
	const inside: FolderFile[] = [];
	// A folder hands out its contents in parts of about a hundred.
	for (;;) {
		const part = await new Promise<FileSystemEntry[]>((resolve, reject) =>
			reader.readEntries(resolve, reject),
		);
		if (part.length === 0) return inside;
		for (const child of part) inside.push(...(await filesIn(child)));
	}
}

/** Files and folders dropped on the page. Call it before the event ends. */
export function droppedFolderFiles(data: DataTransfer): Promise<FolderFile[]> {
	const entries = Array.from(data.items ?? []).map((item) =>
		item.kind === "file" ? item.webkitGetAsEntry?.() : null,
	);
	if (!entries.some((entry) => entry?.isDirectory))
		return Promise.resolve(pickedFolderFiles(data.files));
	return Promise.all(
		entries.map((entry) => (entry ? filesIn(entry) : [])),
	).then((found) => found.flat());
}

/** Phones offer single files only. */
export const canPickFolder = () =>
	typeof HTMLInputElement !== "undefined" &&
	"webkitdirectory" in HTMLInputElement.prototype &&
	!window.matchMedia?.("(pointer: coarse)").matches;

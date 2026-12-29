/** True when `path` is the folder itself or a folder inside it. */
export function isInOutputFolder(
	path: string | null | undefined,
	folder: string | null | undefined,
): boolean {
	return Boolean(
		folder && path && (path === folder || path.startsWith(`${folder}/`)),
	);
}

/** The folder's own name: the last part of its path. */
export function outputFolderName(path: string | null | undefined): string {
	return path?.split("/").pop() ?? "";
}

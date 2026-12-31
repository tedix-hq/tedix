import type { QueryClient } from "@tanstack/react-query";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "@tedix/api-contract/utils/os-output-limits";
import { canvasOutputsQueryOptions } from "@/lib/query-options/workspaces";

/** Where a file sits that is in no folder, as people read it. */
export const NO_FOLDER = "main Files list";

/**
 * Apply a pin or folder change to the workspace's Files list before the
 * server confirms it, so the row moves the moment the person acts instead of
 * after the refetch. Returns an undo that restores the list as it was.
 */
export async function patchWorkspaceOutputs(
	queryClient: QueryClient,
	workspaceId: string,
	change: (row: OsOutput) => OsOutput,
): Promise<() => void> {
	const { queryKey } = canvasOutputsQueryOptions(workspaceId);
	await queryClient.cancelQueries({ queryKey });
	const previous = queryClient.getQueryData(queryKey);
	queryClient.setQueryData(queryKey, (current) =>
		current ? { ...current, items: current.items.map(change) } : current,
	);
	return () => queryClient.setQueryData(queryKey, previous);
}

/** The path a file in `path` ends up in when folder `from` becomes `to`. */
export function renamedFolderPath(
	path: string | null | undefined,
	from: string,
	to: string | null,
): string | null | undefined {
	if (path === from) return to;
	if (path?.startsWith(`${from}/`))
		return to === null ? null : `${to}${path.slice(from.length)}`;
	return path;
}

/**
 * The folder path a typed name becomes: trimmed, empty segments dropped.
 * Returns null when nothing usable remains.
 */
export function normalizeFolderInput(value: string): string | null {
	const path = value
		.split("/")
		.map((segment) => segment.trim())
		.filter(Boolean)
		.join("/")
		.slice(0, OS_OUTPUT_FOLDER_PATH_MAX_LENGTH)
		.replace(/\/$/, "");
	return path || null;
}

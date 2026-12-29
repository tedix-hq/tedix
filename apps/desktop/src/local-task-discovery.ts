import { call } from "./local-rpc";
import type { TaskSource } from "./local-task-sources";

export type WorkItem = {
	id: string;
	version: number;
	title: string;
	projectId: string | null;
	description: string | null;
	executorType: string | null;
	executorId: string | null;
	dispatchState: string | null;
};

/** The start of a folder project's key; see `openFolderWorkspace`. */
export const FOLDER_PROJECT_KEY = "folder-";

/**
 * Tasks to start in the chosen folder: its own project's, and any filed under
 * a project that is no folder's, such as one made on the Work page. A task of
 * another folder waits until that folder is chosen again.
 */
export async function listReadyFolderTasks(
	projectId: string,
	sources: readonly TaskSource[],
): Promise<WorkItem[]> {
	const { data } = await call<{ data: WorkItem[] }>("workItems/list", {
		disposition: "accepted",
		executorType: "external_agent",
		executor: sources.map(({ executor }) => executor),
		dispatchReadyOnly: true,
		limit: 100,
		offset: 0,
	});
	if (data.every((item) => item.projectId === projectId)) return data;
	const projects = await call<{ data: { id: string; key: string }[] }>(
		"projects/list",
		{ limit: 100 },
	);
	const otherFolders = new Set(
		projects.data
			.filter(
				({ id, key }) => id !== projectId && key.startsWith(FOLDER_PROJECT_KEY),
			)
			.map(({ id }) => id),
	);
	return data.filter((item) => !otherFolders.has(item.projectId ?? ""));
}

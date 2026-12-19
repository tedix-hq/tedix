import { call } from "./local-rpc";
import type { TaskSource } from "./local-task-sources";

export type WorkItem = {
	id: string;
	title: string;
	description: string | null;
	executorType: string | null;
	executorId: string | null;
	dispatchState: string | null;
};

export async function listReadyFolderTasks(
	projectId: string,
	sources: readonly TaskSource[],
): Promise<WorkItem[]> {
	const { data } = await call<{ data: WorkItem[] }>("workItems/list", {
		projectId,
		disposition: "accepted",
		executorType: "external_agent",
		executor: sources.map(({ executor }) => executor),
		dispatchReadyOnly: true,
		limit: 50,
		offset: 0,
	});
	return data;
}

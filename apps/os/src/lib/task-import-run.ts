import {
	type ImportTasksInputSchema,
	TASK_IMPORT_BATCH,
	TASK_IMPORT_MAX,
} from "@tedix/api-contract/schemas/work-item-import";
import type { z } from "zod";
import { osApi } from "@/lib/api";

type ImportInput = z.input<typeof ImportTasksInputSchema>;
export type ImportRow = ImportInput["tasks"][number];
export type ImportTarget = { projectId: string } | { workspaceId: string };
export type ImportCounts = { added: number; known: number; accepted: boolean };

/** Sends the tasks in parts. A part sent twice adds nothing twice. */
export async function importTasks(
	list: {
		importId: string;
		name: string;
		target: ImportTarget;
		sourceDocumentId?: string;
	},
	tasks: readonly ImportRow[],
	onProgress?: (done: number) => void,
): Promise<ImportCounts> {
	const counts: ImportCounts = { added: 0, known: 0, accepted: false };
	for (let from = 0; from < tasks.length; from += TASK_IMPORT_BATCH) {
		const part = tasks.slice(from, from + TASK_IMPORT_BATCH);
		const { results, accepted } = await osApi.workItems.importTasks({
			importId: list.importId,
			name: list.name.slice(0, 200),
			...list.target,
			sourceDocumentId: list.sourceDocumentId,
			tasks: part,
		});
		const added = results.filter(({ status }) => status === "added").length;
		counts.added += added;
		counts.known += results.length - added;
		counts.accepted = accepted;
		onProgress?.(from + part.length);
	}
	return counts;
}

export async function undoImport(
	importId: string,
): Promise<{ undone: number; kept: number }> {
	let undone = 0;
	// Every call takes some back or reports none left.
	for (let calls = 0; calls <= TASK_IMPORT_MAX / 10; calls += 1) {
		const result = await osApi.workItems.undoTaskImport({ importId });
		undone += result.undone;
		if (result.remaining === 0) return { undone, kept: result.kept };
	}
	throw new Error("Some tasks could not be taken back. Try again.");
}

const tasksText = (count: number) =>
	count === 1 ? "1 task" : `${count} tasks`;

/** "12 tasks taken back. 1 task stays because somebody worked on it." */
export function undoneText({ undone, kept }: { undone: number; kept: number }) {
	const back = undone
		? `${tasksText(undone)} taken back.`
		: "No task was taken back.";
	if (!kept) return back;
	return `${back} ${tasksText(kept)} ${kept === 1 ? "stays" : "stay"}, because somebody has already accepted or worked on ${kept === 1 ? "it" : "them"}.`;
}

import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	FindImportedTasksInputSchema,
	FindImportedTasksResultSchema,
	ImportTasksInputSchema,
	ImportTasksResultSchema,
	ListTaskImportsResultSchema,
	UndoTaskImportInputSchema,
	UndoTaskImportResultSchema,
} from "../schemas/work-item-import";

export const workItemImportProcedures = {
	importTasks: oc
		.route({
			method: "POST",
			path: "/imports/tasks",
			summary: "Bring in a list of tasks",
			description:
				"Add up to 20 tasks for people from a document, spreadsheet, list or another tool. Send a longer list in several calls with the same importId. A task whose key was brought in before is left as it is. To save a whole preview of up to 1,000 tasks, set matchPreview. This returns a conflict if another import added any previewed task. Document tasks wait for a decision. For other imports, tasks an owner or admin brings in are accepted right away. Undo all of them with undo_task_import.",
			mcp: { tool: "import_tasks", kind: "write", scope: "mcp:work.write" },
		})
		.input(ImportTasksInputSchema)
		.output(ImportTasksResultSchema),

	findImportedTasks: oc
		.route({
			method: "POST",
			path: "/imports/find",
			summary: "Find tasks that were brought in before",
			description:
				"Say which of these keys an earlier import already brought in. Changes nothing.",
			mcp: {
				tool: "find_imported_tasks",
				kind: "read",
				scope: "mcp:work.read",
			},
		})
		.input(FindImportedTasksInputSchema)
		.output(FindImportedTasksResultSchema),

	listTaskImports: oc
		.route({
			method: "GET",
			path: "/imports/recent",
			summary: "List recent task imports",
			description:
				"The newest imports of tasks: your own, or everyone's for an owner or admin.",
			mcp: { tool: "list_task_imports", scope: "mcp:work.read" },
		})
		.output(ListTaskImportsResultSchema),

	undoTaskImport: oc
		.route({
			method: "POST",
			path: "/imports/undo",
			summary: "Undo a task import",
			description:
				"Cancel the tasks one import brought in. Tasks somebody has commented on, started, handed in or finished stay. Takes back up to 20 tasks a call; repeat until remaining is 0. The empty project this import created is also archived if it has no other work or uses. The same list can be brought in again afterwards.",
			mcp: {
				tool: "undo_task_import",
				kind: "destructive",
				scope: "mcp:work.write",
			},
		})
		.input(UndoTaskImportInputSchema)
		.output(UndoTaskImportResultSchema),
};

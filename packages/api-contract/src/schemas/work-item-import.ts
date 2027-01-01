/** Bringing a list of tasks in from another tool or a spreadsheet. */
import * as z from "zod";
import { WorkItemPrioritySchema } from "./work-item-record";

/** Tasks in one call; the app sends a long list in several calls. */
export const TASK_IMPORT_BATCH = 20;
/** Tasks one import can hold. */
export const TASK_IMPORT_MAX = 1_000;
/** Tasks one undo call takes back; the caller repeats until none are left. */
export const TASK_IMPORT_UNDO_BATCH = 20;

const TaskImportKeySchema = z
	.string()
	.trim()
	.min(1)
	.max(700)
	.describe(
		"What makes this task the same one on a second try, such as its ID in the other tool. A task whose key was brought in before is not added again.",
	);

export const ImportTasksInputSchema = z
	.strictObject({
		importId: z
			.uuid()
			.describe("The same for every call of one import, and used to undo it."),
		name: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.describe("What people call this import, usually the file name."),
		projectId: z.uuid().optional(),
		workspaceId: z
			.uuid()
			.optional()
			.describe("Add the tasks to this workspace without a project."),
		sourceDocumentId: z.uuid().optional(),
		tasks: z
			.array(
				z.strictObject({
					key: TaskImportKeySchema,
					title: z.string().trim().min(1).max(500),
					description: z.string().max(10_000).optional(),
					dueDate: z.iso.date().optional(),
					startDate: z.iso.date().optional(),
					priority: WorkItemPrioritySchema.optional(),
					ownerId: z
						.string()
						.min(1)
						.max(300)
						.nullable()
						.optional()
						.describe(
							"The member who does the task. Omit to use the importing person, or pass null to leave a document task unassigned.",
						),
				}),
			)
			.min(1)
			.max(TASK_IMPORT_BATCH),
	})
	.refine((input) => !input.projectId !== !input.workspaceId, {
		message: "Choose one project or one workspace for the tasks",
	});

export const ImportTasksResultSchema = z.object({
	results: z
		.array(
			z.object({
				status: z.enum(["added", "already_here"]),
				workItemId: z.uuid(),
			}),
		)
		.describe("One entry for each task, in the order they were sent."),
	accepted: z
		.boolean()
		.describe(
			"Whether the tasks are accepted. Otherwise an owner or admin decides on each.",
		),
});

export const FindImportedTasksInputSchema = z.strictObject({
	keys: z.array(TaskImportKeySchema).min(1).max(TASK_IMPORT_MAX),
});
export const FindImportedTasksResultSchema = z.object({
	known: z.array(z.string()).describe("The keys that were brought in before."),
});

export const TaskImportSchema = z.object({
	importId: z.uuid(),
	name: z.string(),
	createdAt: z.string(),
	total: z.number().int(),
	open: z
		.number()
		.int()
		.describe("Tasks nobody has worked on yet, which an undo takes back."),
});
export const ListTaskImportsResultSchema = z.object({
	imports: z.array(TaskImportSchema),
});

export const UndoTaskImportInputSchema = z.strictObject({
	importId: z.uuid(),
});
export const UndoTaskImportResultSchema = z.object({
	archivedProjectName: z
		.string()
		.optional()
		.describe(
			"The name of the empty project this call archived, if the import created it.",
		),
	undone: z.number().int().describe("Tasks this call took back."),
	remaining: z
		.number()
		.int()
		.describe("Tasks still to take back. Call again until this is 0."),
	kept: z
		.number()
		.int()
		.describe("Tasks that stay because somebody has already worked on them."),
});

import * as z from "zod";

const taskTitle = z.string().trim().min(1).max(200);
const singleLine = z
	.string()
	.trim()
	.min(1)
	.regex(/^[^\r\n]+$/);

export const OsBlueprintStarterTaskSchema = z.union([
	taskTitle,
	z.strictObject({
		title: taskTitle,
		day: z
			.number()
			.int()
			.min(1)
			.max(365)
			.optional()
			.describe("Due on this day, counting the start date as day 1"),
		link: singleLine
			.max(2000)
			.regex(/^(https?:\/\/|\/(?!\/))[^\s()<>]+$/)
			.optional()
			.describe("Handbook section: a web address or a /outputs/<id> path"),
		ask: singleLine
			.max(120)
			.optional()
			.describe("Person to ask about this task; the buddy when left out"),
	}),
]);

export const OsBlueprintStarterContentSchema = z
	.strictObject({
		documents: z
			.array(
				z.strictObject({
					title: z.string().trim().min(1).max(200),
					text: z.string().trim().min(1).max(20_000),
				}),
			)
			.max(10),
		tasks: z.array(OsBlueprintStarterTaskSchema).max(25),
	})
	.refine(({ documents, tasks }) => documents.length + tasks.length > 0)
	.describe(
		"Reviewed starter text only. Use '- [ ]' lines for checklist items. Remove names, dates, and private details from the text before saving. A task is a title, or a title with a day, handbook link and person to ask.",
	);

export const OsBlueprintStarterSetupSchema = z.strictObject({
	revisionId: z.uuid().describe("Template revision reviewed before creation"),
	startDate: z.iso.date(),
	buddy: z
		.string()
		.trim()
		.min(1)
		.max(120)
		.regex(/^[^\r\n]+$/)
		.describe("Buddy display name for this workspace; grants no access"),
	memberUserId: z
		.string()
		.min(1)
		.optional()
		.describe(
			"Active member who does the tasks. Owners and admins only; grants no access",
		),
});

export type OsBlueprintStarterTask = z.infer<
	typeof OsBlueprintStarterTaskSchema
>;

/** The long form of a task, whichever way the template wrote it. */
export function starterTask(task: OsBlueprintStarterTask) {
	return typeof task === "string" ? { title: task } : task;
}

export type OsBlueprintStarterContent = z.infer<
	typeof OsBlueprintStarterContentSchema
>;
export type OsBlueprintStarterSetup = z.infer<
	typeof OsBlueprintStarterSetupSchema
>;

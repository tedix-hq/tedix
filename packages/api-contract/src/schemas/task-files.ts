import * as z from "zod";
import {
	WorkspaceFileMetadataSchema,
	WorkspaceFilePartSchema,
} from "@tedix/api-contract/schemas/workspace-files";

/** The source provider of a file uploaded to a task. Its external ID is the file ID. */
export const TASK_FILE_PROVIDER = "tedix-task-file";

/** One comment, or one new task, carries at most this many files. */
export const TASK_FILE_LIMIT = 20;

export function taskFileMediaUrl(
	orgId: string,
	workItemId: string,
	fileId: string,
) {
	return `/api/workspace-files/${encodeURIComponent(orgId)}/${workItemId}/${fileId}/media?task=1`;
}

export const TaskFileSchema = WorkspaceFileMetadataSchema.extend({
	fileId: z.uuid(),
});
export type TaskFile = z.infer<typeof TaskFileSchema>;

export const TaskFileReferenceSchema = z.strictObject({
	workItemId: z.uuid().describe("Task that holds the file."),
	fileId: z
		.uuid()
		.describe(
			`File ID from the upload, from a comment's metadata.taskFiles, or the externalId of a task source whose provider is ${TASK_FILE_PROVIDER}.`,
		),
});

export const RequestTaskFileUploadInputSchema = z.strictObject({
	workItemId: TaskFileReferenceSchema.shape.workItemId,
	...WorkspaceFileMetadataSchema.shape,
});
export const RequestTaskFileUploadResultSchema = z.object({
	fileId: z.uuid(),
	expiresAt: z.iso.datetime(),
	partSize: z.number(),
	parts: z.array(
		z.object({ partNumber: z.number(), url: z.url(), size: z.number() }),
	),
});

export const ConfirmTaskFileUploadInputSchema = TaskFileReferenceSchema.extend({
	parts: z.array(WorkspaceFilePartSchema).min(1).max(25),
});

export const GetTaskFileResultSchema = TaskFileSchema.extend({
	url: z.string(),
	expiresAt: z.iso.datetime(),
	canRemove: z
		.boolean()
		.describe("Whether the caller may delete the file from the task."),
});

const CommentTaskFilesSchema = z.object({
	taskFiles: z.array(TaskFileSchema).max(TASK_FILE_LIMIT),
});

/** The files a comment was posted with. */
export function commentTaskFiles(metadata: unknown): TaskFile[] {
	const parsed = CommentTaskFilesSchema.safeParse(metadata);
	return parsed.success ? parsed.data.taskFiles : [];
}

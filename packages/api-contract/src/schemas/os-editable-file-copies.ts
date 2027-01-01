import * as z from "zod";
import { OS_OUTPUT_BATCH_LIMIT, OsOutputIdsSchema } from "./os-output-bulk";
import { OsOutputFolderPathSchema } from "./os-output-folder";

export const EditableCopySelectionSchema = z
	.object({
		workspaceId: z.uuid(),
		outputIds: OsOutputIdsSchema.optional().describe(
			"IDs of uploaded files from the workspace Files list.",
		),
		folderPath: OsOutputFolderPathSchema.optional().describe(
			"Folder path. Includes files in subfolders.",
		),
	})
	.refine(
		({ outputIds, folderPath }) => Boolean(outputIds) !== Boolean(folderPath),
		"Choose files or one folder.",
	);

const reviewedFile = z.object({ outputId: z.uuid(), revisionId: z.uuid() });
const fileRows = z.object({ outputId: z.uuid(), title: z.string() });
const fileFailure = fileRows.extend({ error: z.string() });
export const EditableCopyPreviewSchema = z.object({
	batchId: z.uuid(),
	files: z.array(
		z.union([
			fileFailure,
			fileRows.merge(reviewedFile).extend({
				folderPath: OsOutputFolderPathSchema.nullable(),
				changes: z.array(z.string()),
				notes: z.array(z.string()),
			}),
		]),
	),
});

export const EditableCopyCreateSchema = z.object({
	workspaceId: z.uuid(),
	batchId: z
		.uuid()
		.describe("Batch ID returned by preview_editable_file_copies."),
	files: z
		.array(reviewedFile)
		.min(1)
		.max(OS_OUTPUT_BATCH_LIMIT)
		.describe(
			"Only files the user reviewed, with the corresponding revision IDs from preview_editable_file_copies.",
		),
});

export const EditableCopyResultSchema = z.object({
	batchId: z.uuid(),
	files: z.array(z.union([fileFailure, fileRows.extend({ copyId: z.uuid() })])),
});

export const EditableCopyUndoSchema = z.object({
	workspaceId: z.uuid(),
	batchId: z
		.uuid()
		.describe("The batch ID returned by make_editable_file_copies."),
	outputIds: OsOutputIdsSchema.describe(
		"Original upload IDs for the copies to undo, from the result of make_editable_file_copies.",
	),
});

export const EditableCopyUndoResultSchema = z.object({
	files: z.array(
		z.union([fileFailure, z.object({ outputId: z.uuid(), copyId: z.uuid() })]),
	),
});

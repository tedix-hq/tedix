import * as z from "zod";
import {
	OsOutputFolderArchiveSchema,
	OsOutputSchema,
} from "./os-output-content";
import { OsOutputFolderPathSchema } from "./os-output-folder";

export const OS_OUTPUT_BATCH_LIMIT = 200;
export const OsOutputIdsSchema = z
	.array(z.uuid())
	.min(1)
	.max(OS_OUTPUT_BATCH_LIMIT);

export const OS_OUTPUT_ZIP_FILE_LIMIT = 100;
export const OS_OUTPUT_ZIP_CHAT_LIMIT = 100;
export const OS_OUTPUT_ZIP_MIB_LIMIT = 20;
export const OS_OUTPUT_ZIP_INVENTORY_NAME = "Workspace contents.txt";

export const OutputZipTargetSchema = z
	.strictObject({
		outputIds: z
			.array(z.uuid())
			.min(1)
			.max(OS_OUTPUT_ZIP_FILE_LIMIT)
			.optional(),
		folderPath: OsOutputFolderPathSchema.optional().describe(
			"Folder to download with its subfolders; omit outputIds",
		),
	})
	.refine(
		({ outputIds, folderPath }) => Boolean(outputIds) !== Boolean(folderPath),
		"Supply either outputIds or folderPath",
	);

export const OutputZipSelectionSchema = z
	.strictObject({
		workspaceId: z
			.uuid()
			.optional()
			.describe("Required for a folder download; alone, the whole workspace"),
		outputIds: z
			.array(z.uuid())
			.min(1)
			.max(OS_OUTPUT_ZIP_FILE_LIMIT)
			.optional(),
		folderPath: OsOutputFolderPathSchema.optional().describe(
			"Folder to download with its subfolders; omit outputIds",
		),
	})
	.refine(
		({ outputIds, folderPath }) => !(outputIds && folderPath),
		"Supply either outputIds or folderPath",
	)
	.refine(
		({ workspaceId, outputIds, folderPath }) =>
			Boolean(outputIds || folderPath || workspaceId),
		"Supply outputIds, a folderPath or a workspaceId",
	)
	.refine(
		({ workspaceId, folderPath }) => !folderPath || Boolean(workspaceId),
		"A workspaceId is required for a folder download",
	);

export type OutputZipSelection = z.infer<typeof OutputZipSelectionSchema>;

export const OutputZipLinkSchema = z.object({
	download: z.string(),
});

// Keep an object at the root for MCP tool discovery.
export const OutputSelectionSchema = z
	.strictObject({
		outputId: z
			.uuid()
			.optional()
			.describe("One file; omit when using outputIds"),
		outputIds: OsOutputIdsSchema.optional().describe(
			"1–200 files; omit outputId",
		),
	})
	.refine(
		({ outputId, outputIds }) => Boolean(outputId) !== Boolean(outputIds),
		"Supply exactly one of outputId or outputIds",
	);

export const FolderArchiveSelectionSchema = z.strictObject({
	path: OsOutputFolderPathSchema,
	expectedCount: z.number().int().nonnegative(),
});

export const ArchivedFolderInputSchema = z.strictObject({
	workspaceId: z.uuid(),
	archiveId: z.uuid(),
});

const ReviewedArchivedFileSchema = z.strictObject({
	id: z.uuid(),
	revisionId: z.uuid(),
	updatedAt: z.string().min(1).max(64),
});

export const ArchivedFolderPreviewSchema = z.object({
	folder: OsOutputFolderArchiveSchema,
	files: z.array(
		ReviewedArchivedFileSchema.extend({
			title: z.string(),
			folderPath: z.string().nullable(),
		}),
	),
});

export const ArchivedFolderRestoreSchema = ArchivedFolderInputSchema.extend({
	files: z.array(ReviewedArchivedFileSchema).min(1),
});

export const OutputRestoreSelectionSchema = z
	.strictObject({
		...OutputSelectionSchema.shape,
		folder: ArchivedFolderRestoreSchema.optional(),
	})
	.refine(
		({ outputId, outputIds, folder }) =>
			[outputId, outputIds, folder].filter(Boolean).length === 1,
		"Supply exactly one of outputId, outputIds or folder",
	);

export const OutputMutationSchema = z.object({ output: OsOutputSchema });
export const OutputMoveSchema = OutputMutationSchema.extend({
	previousWorkspaceId: z.string().nullable(),
});

export const OutputInUseSchema = z.object({
	code: z.literal("ROW_IN_USE"),
	dependents: z.array(z.object({ key: z.string(), label: z.string() })),
});

export const OutputRefusalSchema = z.object({
	outputId: z.uuid(),
	code: z.string(),
	message: z.string(),
	data: OutputInUseSchema.optional(),
});

export function outputBatchResult<T extends z.ZodType>(change: T) {
	return z.object({
		applied: z.array(change),
		refused: z.array(OutputRefusalSchema),
	});
}

export function singleOutputResult(
	result: z.infer<typeof OutputMutationSchema> | { applied: unknown[] },
) {
	if ("output" in result) return result;
	throw new Error("Expected the result of a single file operation");
}

import { z } from "zod";
import {
	includeOfficeComments,
	type WordExportCommentCounts,
} from "./os-output-comments";
import {
	includeWordSuggestions,
	OsOutputExportFormatSchema,
} from "./os-output-content";
import { OsOutputFolderPathSchema } from "./os-output-folder";
import { WorkspaceChatFileLocationSchema } from "./workspace-files";
import { duplicateDocumentInput } from "./os-output-revision-procedures";
import { nameOutputRevisionResult } from "./os-output-version-name";
import {
	ArchivedFolderRestoreSchema,
	FolderArchiveSelectionSchema,
	OsOutputIdsSchema,
	OutputRefusalSchema,
	OutputZipTargetSchema,
} from "./os-output-bulk";
import { AcknowledgeDependentsSchema } from "./common";
import { ConfirmSheetYearCopySchema } from "./os-sheet-year-copy";

const id = z.uuid();
const name = z.string().trim().min(1).max(120);

export const WorkspaceFileActionSchema = z.union([
	z.object({
		kind: z.literal("folderArchive"),
		method: z.literal("archive"),
		folder: FolderArchiveSelectionSchema,
	}),
	z.object({
		kind: z.literal("folderRestore"),
		method: z.literal("restore"),
		folder: ArchivedFolderRestoreSchema.omit({ workspaceId: true }),
	}),
	z.object({
		kind: z.literal("outputZip"),
		method: z.literal("downloadZip"),
		selection: OutputZipTargetSchema,
	}),
	z.object({
		kind: z.literal("outputBatch"),
		method: z.enum(["archive", "restore"]),
		outputIds: OsOutputIdsSchema,
	}),
	z.object({
		kind: z.literal("outputBatch"),
		method: z.literal("move"),
		outputIds: OsOutputIdsSchema,
		workspaceId: id,
	}),
	z.object({
		kind: z.literal("outputBatch"),
		method: z.literal("setFolder"),
		outputIds: OsOutputIdsSchema,
		folderPath: OsOutputFolderPathSchema.nullable(),
	}),
	z.object({
		kind: z.literal("output"),
		method: z.literal("rename"),
		id,
		title: name,
	}),
	nameOutputRevisionResult.extend({
		kind: z.literal("output"),
		method: z.literal("nameRevision"),
		id,
	}),
	z.object({
		kind: z.literal("output"),
		method: z.enum(["archive", "restore"]),
		id,
	}),
	z.object({
		kind: z.literal("output"),
		method: z.literal("move"),
		id,
		workspaceId: id,
	}),
	z.object({
		kind: z.literal("output"),
		method: z.literal("duplicate"),
		id,
		title: name.optional(),
		yearCopy: ConfirmSheetYearCopySchema.optional(),
		...duplicateDocumentInput,
	}),
	z.object({
		kind: z.literal("output"),
		method: z.literal("draftAgenda"),
		id,
		title: name.optional(),
	}),
	z.object({
		kind: z.literal("output"),
		method: z.literal("setFolder"),
		id,
		folderPath: OsOutputFolderPathSchema.nullable(),
	}),
	z.object({
		kind: z.literal("output"),
		method: z.literal("pin"),
		id,
		pinned: z.boolean(),
	}),
	// Permanent. The chat always asks the person first.
	z.object({ kind: z.literal("output"), method: z.literal("delete"), id }),
	z.object({
		kind: z.literal("output"),
		method: z.literal("export"),
		id,
		format: OsOutputExportFormatSchema,
		includeComments: includeOfficeComments,
		includeSuggestions: includeWordSuggestions,
	}),
	// Folders belong to the workspace the chat is in.
	z.object({
		kind: z.literal("folder"),
		method: z.literal("rename"),
		from: OsOutputFolderPathSchema,
		to: OsOutputFolderPathSchema,
	}),
	z.object({
		kind: z.literal("folder"),
		method: z.literal("delete"),
		path: OsOutputFolderPathSchema,
	}),
	z.object({
		kind: z.literal("chatFile"),
		method: z.literal("save"),
		resourceId: id,
		versionOfOutputId: z.uuid().optional(),
		// Filled by the chat from its own record, never by the model.
		chat: WorkspaceChatFileLocationSchema.optional(),
	}),
	z.object({ kind: z.literal("app"), method: z.literal("rename"), id, name }),
	z.object({
		kind: z.literal("app"),
		method: z.enum(["archive", "restore"]),
		id,
	}),
	z.object({
		kind: z.literal("resource"),
		method: z.literal("rename"),
		id,
		name,
	}),
	z.object({ kind: z.literal("resource"), method: z.literal("remove"), id }),
	// Sets this workspace's icon from an image the person uploaded to the chat.
	z.object({
		kind: z.literal("workspace"),
		method: z.literal("setIcon"),
		resourceId: id,
	}),
]);

export type WorkspaceFileAction = z.infer<typeof WorkspaceFileActionSchema>;

export const WorkspaceFileStateSchema = z.object({
	id,
	name: z.string(),
	status: z.enum(["active", "archived", "removed"]),
	workspaceId: id,
	revisionId: id.nullable().optional(),
	folderPath: z.string().nullable().optional(),
	pinned: z.boolean().optional(),
});

export type WorkspaceFileState = z.infer<typeof WorkspaceFileStateSchema>;

export const WorkspaceFileUndoSchema = z.object({
	action: z.union([
		WorkspaceFileActionSchema,
		z.object({ kind: z.literal("resource"), method: z.literal("restore"), id }),
		z.object({
			kind: z.literal("folderArchive"),
			method: z.literal("restore"),
			files: z.array(z.object({ id, updatedAt: z.string() })).min(1),
		}),
	]),
	expected: WorkspaceFileStateSchema,
});

export type WorkspaceFileUndo = z.infer<typeof WorkspaceFileUndoSchema>;

export interface WorkspaceFileActionResult {
	destinationName?: string;
	item: WorkspaceFileState;
	namedVersion?: z.infer<typeof nameOutputRevisionResult>;
	taskResultWarning?: string;
	batch?: {
		applied: WorkspaceFileState[];
		refused: z.infer<typeof OutputRefusalSchema>[];
	};
	undo?: WorkspaceFileUndo;
	/** Same-origin link to an exported file. */
	download?: string;
	commentCounts?: WordExportCommentCounts;
	/** Fields of the template that got no value and still stand in the copy. */
	openFields?: string[];
	/** How many files a folder change moved. */
	moved?: number;
}

const scope = {
	organizationId: z.string().min(1),
	workspaceId: id,
	userId: z.string().min(1),
};

export const WorkspaceFileRequestSchema = z.discriminatedUnion("phase", [
	z.object({
		...scope,
		phase: z.literal("prepare"),
		action: WorkspaceFileActionSchema,
	}),
	z.object({
		...scope,
		phase: z.literal("apply"),
		action: WorkspaceFileActionSchema,
		turnId: z.string().min(1),
		expected: WorkspaceFileStateSchema.optional(),
	}),
	z.object({
		...scope,
		phase: z.literal("undo"),
		undo: WorkspaceFileUndoSchema,
		acknowledgeDependents: AcknowledgeDependentsSchema,
	}),
]);

export type WorkspaceFileRequest = z.infer<typeof WorkspaceFileRequestSchema>;

export const WorkspaceUndoneChangesInputSchema = z.object({
	workspaceId: id,
	turnId: z.string().min(1).max(200).optional(),
	changeIds: z.array(z.string().min(1).max(200)).min(1).max(100),
});

export const WorkspaceFileUndoInputSchema = z.object({
	workspaceId: id,
	approvalId: id,
	acknowledgeDependents: AcknowledgeDependentsSchema,
});

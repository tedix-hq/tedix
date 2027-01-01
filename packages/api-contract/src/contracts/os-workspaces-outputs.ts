import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { WorkspaceFileStandingSchema } from "../schemas/workspace-file-standing";
import { SearchCreationSchema } from "../schemas/search-creation";
import {
	ConfirmSheetYearCopySchema,
	SheetYearCopyPlanSchema,
	SheetYearCopyPreviewSchema,
} from "../schemas/os-sheet-year-copy";
import {
	AcknowledgeDependentsSchema,
	idempotencyKeySchema,
} from "../schemas/common";
import {
	OsPresentationLookSummarySchema,
	OsSheetChartSnapshotSchema,
	OsSheetChartSourceSchema,
	OsSlideSheetSourceSchema,
	OsSlideSheetValuesSchema,
	OsSlideSheetLinkProofSchema,
	OsSlideSheetViewSchema,
} from "../schemas/os-output-presentation";
import {
	includeWordSuggestions,
	OsOutputContentInputSchema,
	OsOutputExportFormatSchema,
	OsOutputImageInputSchema,
	OsOutputImageResultSchema,
	OsOutputImageUploadInputSchema,
	OsOutputImageUploadResultSchema,
	OsOutputKindSchema,
	OsOutputRevisionSchema,
	OsOutputSavedAsSchema,
	OsOutputSchema,
	OsSavedDocumentSchema,
	OsOutputStatusSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { OsOutputFolderPathSchema } from "@tedix/api-contract/schemas/os-output-folder";
import {
	PivotCountReadSchema,
	PivotCountRowsSchema,
} from "../schemas/os-output-pivot-count";
import {
	editOutputResult,
	outputChangesInput,
	outputChangesResult,
	patchConflictErrors,
	patchDocumentInput,
	patchOutputInput,
	patchOutputResult,
	patchSlidesInput,
	patchSlidesResult,
	setSheetRangeInput,
	setSheetRangeResult,
} from "../schemas/os-output-patch-procedures";
import {
	duplicateDocumentInput,
	outputHistoryInput,
	outputHistoryResult,
	reviseOutputInput,
	reviseOutputResult,
} from "../schemas/os-output-revision-procedures";
import {
	nameOutputRevisionInput,
	nameOutputRevisionResult,
} from "../schemas/os-output-version-name";
import {
	OsOutputLibraryItemSchema,
	OsOutputMakerFilterSchema,
	OsOutputMakerSchema,
} from "../schemas/os-workspaces";
import {
	AddOsOutputCommentInputSchema,
	DeleteOsOutputCommentInputSchema,
	ImportedWordCommentSchema,
	ImportedExcelCommentSchema,
	includeOfficeComments,
	WordExportCommentCountsSchema,
	ListOsOutputCommentsInputSchema,
	ListOsOutputCommentsResultSchema,
	OS_OUTPUT_COMMENT_THREADS_MAX,
	ResolveOsOutputCommentInputSchema,
} from "../schemas/os-output-comments";
import {
	ArchivedFolderInputSchema,
	ArchivedFolderPreviewSchema,
	outputBatchResult,
	FolderArchiveSelectionSchema,
	OsOutputIdsSchema,
	OutputMoveSchema,
	OutputMutationSchema,
	OutputRestoreSelectionSchema,
	OutputSelectionSchema,
	OutputZipLinkSchema,
	OutputZipSelectionSchema,
	OS_OUTPUT_ZIP_FILE_LIMIT,
	OS_OUTPUT_ZIP_MIB_LIMIT,
} from "../schemas/os-output-bulk";
import {
	revisionConflictErrors,
	listLimitSchema,
	nameSchema,
	outputIdInput,
	outputReviseConflictErrors,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

import {
	EditableCopySelectionSchema,
	EditableCopyPreviewSchema,
	EditableCopyCreateSchema,
	EditableCopyResultSchema,
	EditableCopyUndoSchema,
	EditableCopyUndoResultSchema,
} from "../schemas/os-editable-file-copies";

export const outputsContract = oc.router({
	list: oc
		.route({
			mcp: {
				tool: "list_os_outputs",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			path: "/outputs",
			summary: "List outputs",
			description:
				"Find documents, notes, sheets and presentations in a workspace. Before making a presentation, use workspaceId and presentationLooks=true to find saved looks and their layout names, placeholder IDs and prompts. Before writing an offer, letter or other document, use savedAs=template and savedAs=look to find a fitting template and the company's look. A page may be short or empty after access checks; continue with nextOffset until it is null.",
		})
		.input(
			z.strictObject({
				workspaceId: z
					.string()
					.uuid()
					.optional()
					.describe("Limit to one workspace"),
				kind: OsOutputKindSchema.optional().describe("Omit for all kinds"),
				status: OsOutputStatusSchema.optional().describe(
					"Omit for all statuses",
				),
				presentationLooks: z
					.boolean()
					.optional()
					.describe(
						"With workspaceId, return only saved looks from active presentations. Overrides kind and status and scans at most 20 presentations per page.",
					),
				savedAs: OsOutputSavedAsSchema.optional().describe(
					"With workspaceId, return only the looks or the templates kept for new documents, with each template's fields in saved.",
				),
				limit: listLimitSchema,
				offset: z.coerce
					.number()
					.int()
					.nonnegative()
					.default(0)
					.describe("Use nextOffset from the previous page"),
			}),
		)
		.output(
			z.object({
				items: z.array(OsOutputSchema),
				looks: z.array(OsPresentationLookSummarySchema).optional(),
				saved: z.array(OsSavedDocumentSchema).optional(),
				/** True when another page may contain readable outputs. */
				truncated: z.boolean(),
				nextOffset: z.number().int().nonnegative().nullable(),
			}),
		),
	sourceStatus: oc
		.route({
			method: "GET",
			path: "/outputs/source-status",
			summary:
				"Read source dates, replacements and evidence for a workspace's uploaded files",
		})
		.route({
			mcp: {
				tool: "list_workspace_file_source_status",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(z.object({ workspaceId: z.uuid() }))
		.output(z.object({ items: z.array(WorkspaceFileStandingSchema) })),
	library: oc
		.route({
			method: "GET",
			path: "/output-library",
			summary: "List Tedix OS outputs with compact previews and provenance",
			description:
				"Returns bounded, inert previews plus canonical workspace and creator provenance.",
		})
		.route({
			mcp: {
				tool: "list_os_output_library",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(
			z.object({
				workspaceId: z
					.string()
					.uuid()
					.optional()
					.describe("Optional workspace grouping filter"),
				kind: OsOutputKindSchema.optional().describe(
					"Optional format filter; omitted returns every output kind",
				),
				status: OsOutputStatusSchema.optional().describe(
					"With no workspaceId, active excludes files in archived workspaces and archived includes them. With a workspaceId, filters by the file's own status. Omit to return both.",
				),
				maker: OsOutputMakerFilterSchema.optional().describe(
					"Only files made by this person, tedi, or agent. Use includeMakers to find their kind and id.",
				),
				createdFrom: SearchCreationSchema.shape.createdFrom,
				createdBefore: SearchCreationSchema.shape.createdBefore,
				includeMakers: z
					.boolean()
					.optional()
					.describe(
						"Include named makers of visible files for the workspace, format and status, before search and pagination.",
					),
				search: z
					.string()
					.trim()
					.max(200)
					.optional()
					.describe(
						"Words in the title, indexed excerpt, displayed sheet cells, or a recorded former sheet title. A match by cell includes its location; a match by former title includes that title.",
					),
				recoverSearch: z.boolean().optional(),
				before: z
					.object({
						archivedAt: z.string().max(64).optional(),
						searchExact: z.boolean().optional(),
						updatedAt: z.string().min(1).max(64),
						outputId: z.string().min(1).max(256),
					})
					.optional()
					.describe(
						"Continue after the last returned file using its archive time, update time and ID.",
					),
				limit: listLimitSchema,
			}),
		)
		.output(
			z.object({
				items: z.array(OsOutputLibraryItemSchema),
				truncated: z.boolean(),
				makers: z.array(OsOutputMakerSchema).optional(),
			}),
		),
	previewEditableCopies: oc
		.route({
			method: "POST",
			path: "/outputs/editable-copies/preview",
			summary: "Preview editable copies of uploaded files",
			description:
				"Check a selection or folder for Word, Excel, PowerPoint and text files. Show the person each file's changes and refusals before making copies. This operation saves nothing.",
			mcp: {
				tool: "preview_editable_file_copies",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
		})
		.input(EditableCopySelectionSchema)
		.output(EditableCopyPreviewSchema),
	makeEditableCopies: oc
		.route({
			method: "POST",
			path: "/outputs/editable-copies",
			summary: "Make editable copies of uploaded files",
			description:
				"After presenting the per-file preview and getting confirmation, pass the batch and reviewed file revisions. Each copy stays beside its upload. The result lists copies and failures separately by file. Keep the batch ID and the original upload IDs of successful rows for undo.",
			mcp: {
				tool: "make_editable_file_copies",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
		})
		.input(EditableCopyCreateSchema)
		.output(EditableCopyResultSchema),
	undoEditableCopies: oc
		.route({
			method: "POST",
			path: "/outputs/editable-copies/undo",
			summary: "Undo a batch of editable copies",
			description:
				"Archive only copies made by this caller in this exact batch. Use the batch ID and original upload IDs from make_editable_file_copies. Uploaded files stay active.",
			mcp: {
				tool: "undo_editable_file_copies",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
		})
		.input(EditableCopyUndoSchema)
		.output(EditableCopyUndoResultSchema),
	create: oc
		.route({
			mcp: {
				tool: "create_os_output",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs",
			summary: "Create a Tedix OS output",
			description:
				"Write and save a document, note, sheet or presentation in a workspace. Creates an Output and its first revision. For a new presentation, first find a look with list_os_outputs (presentationLooks=true), then create an empty presentation and fill it with patch_os_slides. For a new document, pass lookOutputId from list_os_outputs (savedAs=look); when a template fits, use duplicate_os_output with its fields instead. Match the body kind to kind. Embedded images are saved as tedix-asset references.",
		})
		.input(
			z.object({
				kind: OsOutputKindSchema,
				title: nameSchema,
				idempotencyKey: idempotencyKeySchema("file"),
				workspaceId: z
					.string()
					.uuid()
					.optional()
					.describe("Required for external coding agents"),
				agendaFromDocumentId: z
					.uuid()
					.optional()
					.describe(
						"With kind=document and no content, draft the next meeting agenda from this workspace's previous notes. Link the notes and carry over the current accepted tasks, owners and due dates. Use when the person asks to start the next agenda.",
					),
				content: z
					.union([
						OsOutputContentInputSchema,
						z.string().max(200_000).describe("Document Markdown"),
					])
					.optional()
					.describe(
						"Required for video. Otherwise omit for an empty body. For a simple sheet, set columns to the labels above the grid and rows to the cells starting at row 1.",
					),
				sheetTemplate: z
					.literal("yearly-budget")
					.optional()
					.describe(
						"For kind sheet, omit content and choose yearly-budget for six cost groups, twelve months of plan and actual spending, and a summary.",
					),
				lookOutputId: z
					.uuid()
					.optional()
					.describe(
						"For a document: the saved look to write it in, from list_os_outputs with savedAs=look",
					),
				note: z.string().max(2_000).optional().describe("Revision note"),
				importedExcelComments: z
					.array(ImportedExcelCommentSchema)
					.max(OS_OUTPUT_COMMENT_THREADS_MAX)
					.optional()
					.describe(
						"Open Excel comments and notes on cells in the copied workbook, attributed to the display names in the file.",
					),
				importedWordComments: z
					.array(ImportedWordCommentSchema)
					.max(OS_OUTPUT_COMMENT_THREADS_MAX)
					.optional()
					.describe(
						"Review comments from a Word copy, with exact document text and UTF-16 offsets. Attributed as imported without mentions.",
					),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionSchema,
			}),
		),
	history: oc
		.route({
			mcp: {
				tool: "get_os_output_history",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			summary:
				"Read immutable output versions with source access checked for every version",
			description:
				"For sheet recovery, provide previewSheetRestore with an earlier revision and the selected range. Show only the returned replacements, then pass the same selection as restoreFrom with the returned expectedRevision to set_os_sheet_range. The preview does not change the sheet.",
		})
		.input(outputHistoryInput)
		.output(outputHistoryResult),
	nameRevision: oc
		.route({
			mcp: {
				tool: "name_os_output_revision",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "PATCH",
			path: "/outputs/{outputId}/versions/{revision}/name",
			summary: "Name a saved Sheet version",
			description:
				"Set the name of an existing saved Sheet version. Its cells and revision number stay the same. Use get_os_output_history with namedOnly to find it later.",
		})
		.input(nameOutputRevisionInput)
		.output(nameOutputRevisionResult),
	get: oc
		.route({
			mcp: {
				tool: "get_os_output",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			path: "/outputs/{outputId}",
			summary: "Get an OS output and its current revision",
			description:
				"Read the current revision of an output. For a Sheet pivot count or total, pass pivotCount with the pivot tab ID and zero-based row and column. Read pivotCountRows for the exact contributing source rows; reuse its revision and nextOffset on later pages. For Slides, pass sheetSelection to read native chart or table values. To create a link, also pass sheetLink.presentationId and store the selection and returned sheetLinkProof in the element props. To refresh, pass the saved proof in sheetLink along with the presentation ID. For existing SVG chart links, sheetTabId and sheetChartId still render the saved chart.",
		})
		.input(
			outputIdInput.extend({
				workspaceId: z
					.string()
					.uuid()
					.optional()
					.describe("Read from this workspace when its ID is known"),
				sheetTabId: OsSheetChartSourceSchema.shape.sheetId.optional(),
				sheetChartId: OsSheetChartSourceSchema.shape.chartId.optional(),
				pivotCount: PivotCountReadSchema.optional(),
				sheetSelection: OsSlideSheetSourceSchema.optional(),
				includeSuggestionAuthorName: z.boolean().optional(),
				sheetLink: z
					.object({
						presentationId: z.uuid(),
						proof: OsSlideSheetLinkProofSchema.optional(),
					})
					.optional(),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				currentRevision: OsOutputRevisionSchema,
				suggestionAuthorName: z.string().optional(),
				pivotCountRows: PivotCountRowsSchema.nullable()
					.optional()
					.describe(
						"One page of source rows, or null if the saved cell is not a pivot count.",
					),
				sheetLinkProof: OsSlideSheetLinkProofSchema.optional(),
				sheetValues: OsSlideSheetValuesSchema.nullable()
					.optional()
					.describe(
						"The requested native chart or table values, or null if the selection is missing or does not fit in Slides.",
					),
				sheetChart: OsSheetChartSnapshotSchema.nullable()
					.optional()
					.describe(
						"The requested chart rendered from the current Sheet revision, or null if it has no chart to render.",
					),
				authoringHomeRun: z
					.object({ runId: z.string() })
					.nullable()
					.describe(
						"Exact current-revision authoring run when evidence and conversation access permit; null means unavailable, not human-authored. Run cost is not allocated output cost.",
					),
			}),
		),
	image: oc
		.route({
			mcp: {
				tool: "get_os_output_image",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			path: "/outputs/{outputId}/image",
			summary: "Read one image of a Tedix OS output",
			description:
				"Returns one image of the output as a data URL, so an editor without network access can show it and an agent can look at it. Pass a `tedix-asset:<sha256>` reference from the content to read an image stored with the file; any reference the file does not hold fails NOT_FOUND. Or pass an https link the current revision uses (a slide image, a slide background, the organization logo when the deck has a logo element, or a document image); any other link fails BAD_REQUEST. Links are fetched server-side with the same guards as exports and a 5 MB cap. The stored content is not changed.",
		})
		.input(OsOutputImageInputSchema)
		.output(OsOutputImageResultSchema),
	uploadImage: oc
		.route({
			mcp: {
				tool: "upload_os_output_image",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/images",
			summary: "Store one image with a Tedix OS output",
			description:
				"Stores an image with a presentation or document and returns its `tedix-asset:<sha256>` reference. Put the reference where the content takes an image source, then save the content. The same image stored twice gets the same reference. Nothing in the file changes until its content names the reference. Images embedded as data URLs in saved content are stored the same way automatically, so this call is only needed to keep a large image out of the save request.",
		})
		.input(OsOutputImageUploadInputSchema)
		.output(OsOutputImageUploadResultSchema),
	rename: oc
		.route({
			method: "PATCH",
			path: "/outputs/{outputId}",
			summary: "Rename a Tedix OS output",
			description:
				"Updates only the mutable library title; immutable output revisions and content remain unchanged.",
		})
		.route({
			mcp: { tool: "rename_os_output", kind: "write", scope: "mcp:apps.write" },
		})
		.input(outputIdInput.extend({ title: nameSchema }))
		.output(z.object({ output: OsOutputSchema })),
	move: oc
		.route({
			method: "POST",
			path: "/outputs/{outputId}/move",
			summary: "Move a Tedix OS output to another workspace",
			description:
				"Move one file or up to 200 files to another workspace in the same organization. Files keep their IDs, revisions and creators. You must be able to open the source and destination. Files already there do not change. With outputIds, the response lists applied changes and refusals by file ID.",
		})
		.route({
			mcp: { tool: "move_os_output", kind: "write", scope: "mcp:apps.write" },
		})
		.input(
			OutputSelectionSchema.safeExtend({
				workspaceId: z
					.string()
					.uuid()
					.describe("Workspace to move the output into"),
			}),
		)
		.output(z.union([OutputMoveSchema, outputBatchResult(OutputMoveSchema)])),
	pin: oc
		.route({
			mcp: {
				tool: "pin_workspace_output",
				renameFrom: "outputs_pin",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/pin",
			summary: "Pin or unpin a Tedix OS output in its workspace",
			description:
				"Pinned files list before unpinned ones in the workspace's file list. Pinning is workspace organization, not content; the file's revisions are unchanged.",
		})
		.input(
			outputIdInput.extend({
				pinned: z.boolean().describe("True to pin, false to unpin"),
			}),
		)
		.output(z.object({ output: OsOutputSchema })),
	setFolder: oc
		.route({
			mcp: {
				tool: "set_workspace_output_folder",
				renameFrom: "outputs_set_folder",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/folder",
			summary: "Place a Tedix OS output in a workspace folder",
			description:
				"Set the folder path for one file or up to 200 files within their own workspaces. Null returns files to the workspace root. With outputIds, the response lists applied changes and refusals by file ID.",
		})
		.input(
			OutputSelectionSchema.safeExtend({
				folderPath: OsOutputFolderPathSchema.nullable(),
			}),
		)
		.output(
			z.union([OutputMutationSchema, outputBatchResult(OutputMutationSchema)]),
		),
	listFolders: oc
		.route({
			mcp: {
				tool: "list_workspace_output_folders",
				renameFrom: "outputs_list_folders",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			summary: "List the folder paths in use in a workspace's file list",
		})
		.input(
			z.strictObject({
				workspaceId: z.string().uuid(),
				path: OsOutputFolderPathSchema.optional().describe(
					"Count active files in this folder and its subfolders",
				),
				activeOnly: z
					.boolean()
					.optional()
					.describe(
						"List folders containing active files the caller can open, including ancestor folders",
					),
			}),
		)
		.output(
			z.object({
				items: z.array(z.string()),
				fileCount: z.number().int().nonnegative().optional(),
			}),
		),
	renameFolder: oc
		.route({
			mcp: {
				tool: "rename_workspace_output_folder",
				renameFrom: "outputs_rename_folder",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			summary: "Rename a workspace file folder",
			description:
				"Moves every file in the folder (and its subfolders) to the new path. Returns how many files moved.",
		})
		.input(
			z.object({
				workspaceId: z.string().uuid(),
				from: OsOutputFolderPathSchema,
				to: OsOutputFolderPathSchema,
			}),
		)
		.output(z.object({ moved: z.number().int().nonnegative() })),
	deleteFolder: oc
		.route({
			mcp: {
				tool: "delete_workspace_output_folder",
				renameFrom: "outputs_delete_folder",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			summary: "Delete a workspace file folder, keeping its files",
			description:
				"Active files in the folder and its subfolders return to the workspace root. Archived files keep their paths for restoration. Returns how many files moved.",
		})
		.input(
			z.object({
				workspaceId: z.string().uuid(),
				path: OsOutputFolderPathSchema,
			}),
		)
		.output(z.object({ moved: z.number().int().nonnegative() })),
	previewSheetYearCopy: oc
		.route({
			method: "POST",
			summary: "Preview copying a Sheet into a new year",
			description:
				"Checks saved Sheet inputs, dates, balance mappings, links, and calendar filters without writing. Review the changes and remaining old-year references with the person, then pass the same plan and returned revisionId to duplicate_os_output.",
			mcp: {
				tool: "preview_sheet_year_copy",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(outputIdInput.extend({ plan: SheetYearCopyPlanSchema }))
		.output(SheetYearCopyPreviewSchema),
	duplicate: oc
		.route({
			method: "POST",
			summary: "Duplicate a Tedix OS output",
			description:
				'Creates a new output in the same workspace from the current revision of an existing one. The copy starts at revision 1 with its own id and its own copies of the stored images; the original and its history are unchanged. The copy keeps the source-access requirements of the revision it was made from. Without a title the copy is named after the original with " copy" added. To make a document from a template, pass the template as outputId with a title and fields (an empty object when it has none); without fields the copy is another template. To keep a document as a template or its look for new documents, pass savedAs.',
		})
		.route({
			mcp: {
				tool: "duplicate_os_output",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			outputIdInput.extend({
				title: nameSchema
					.optional()
					.describe('Title of the copy; defaults to "<title> copy"'),
				idempotencyKey: idempotencyKeySchema("file"),
				yearCopy: ConfirmSheetYearCopySchema.optional().describe(
					"Copy a Sheet into a new year. First call preview_sheet_year_copy with the plan, review the result with the person, and use the preview's revisionId and unchanged plan.",
				),
				...duplicateDocumentInput,
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionSchema,
				openFields: z
					.array(z.string())
					.describe("Fields that got no value and still stand in the copy"),
			}),
		),
	revise: oc
		.errors(outputReviseConflictErrors)
		.route({
			mcp: {
				tool: "revise_os_output",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/revisions",
			summary: "Record a new Tedix OS output revision",
			description:
				"Replace the whole body. Supply expectedRevision to merge nonoverlapping edits. Overlap or stricter source access returns CONFLICT. Source access carries forward. Check saved vs unchanged. Use patch tools for partial edits or collaboration for user review of a live draft. Embedded images become tedix-asset references.",
		})
		.input(reviseOutputInput)
		.output(reviseOutputResult),
	patch: oc
		.errors(patchConflictErrors)
		.route({
			mcp: {
				tool: "patch_os_output",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/patch",
			summary: "Save only the changed parts of a Tedix OS output",
			description:
				'Saves a change to a document, sheet or presentation by sending only the parts that changed, as operations against the revision the caller edited (baseRevision). Parts are addressed by path: a property name, `{id}` for a list item that carries an id (a slide, a slide element, a sheet tab, a column), or a position for sheet rows and cells, e.g. ["workbook","sheets",{"id":"sheet-1"},"rows",4,2]. `set` writes a part, `unset` removes a property, `arrange` reorders, adds to or removes from an id list, and `splice` replaces runs of a document\'s top-level blocks (richText.content) or of sheet rows. When newer revisions exist, the server applies the patch to the base and merges changes to different parts. Overlapping changes, including edits that both fill a previously empty sheet row, fail as typed CONFLICT whose data.parts names them; nothing is stored then. To keep a separate sheet entry after that conflict, read the current revision and write to a free row below the saved entry. Every successful save stores a whole new revision, so version history is unchanged. The answer carries the new revision\'s number and, as catchUp, only what the stored content has beyond what the caller sent (someone else\'s merged changes, or images the server moved out of the content): apply it to the content you sent to hold exactly what is stored. The plain copies next to a rich body (blocks, the flat sheet columns/rows, the slide outline) are rebuilt by the server and are never sent. To replace a whole body use revise; for outline-level edits by description use patchDocument or patchSlides.',
		})
		.input(patchOutputInput)
		.output(patchOutputResult),
	changes: oc
		.route({
			mcp: {
				tool: "get_os_output_changes",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			path: "/outputs/{outputId}/changes",
			summary: "Read what changed in a Tedix OS output since a revision",
			description:
				"Returns only what changed between a revision the caller already holds (sinceRevision) and the current one, as a patch against the content of sinceRevision, with the current revision's number and id. patch is null when nothing differs. When the earlier revision can no longer be read, the answer carries the whole current content instead. Source access is checked for the current revision as in get.",
		})
		.input(outputChangesInput)
		.output(outputChangesResult),
	patchDocument: oc
		.errors(revisionConflictErrors)
		.route({
			mcp: {
				tool: "patch_os_document",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/document/patch",
			summary: "Patch a Tedix OS document output block-by-block",
			description:
				"Patch ordered document blocks or set the page orientation for the whole document. To change only orientation, omit ops. Indices follow earlier operations. Keeps file previews and stores embedded images. When a comment asks for a change, a tedi passes suggestForThread so the change is suggested instead of saved.",
		})
		.input(patchDocumentInput)
		.output(editOutputResult),
	patchSlides: oc
		.errors(revisionConflictErrors)
		.route({
			mcp: {
				tool: "patch_os_slides",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/slides/patch",
			summary: "Patch a Tedix OS presentation output slide-by-slide",
			description:
				"Fill a new empty presentation or edit ordered slides; indices follow earlier operations. First use list_os_outputs with workspaceId and presentationLooks=true. Choose a saved look unless a different look is requested. Pass lookOutputId on the first edit, then use layoutId and placeholderText for each slide when the look has layouts. Without a look, title and bullets keep the default layout. Use one message per slide and write speaker notes. Set canvas.elements[].link to an http, https or mailto address to link a whole text box, shape or picture. For Sheet data, call get_os_output with sheetSelection and place its chart or rows in the props of a native chart or table element in canvas.elements. To keep a Sheet source attached, also request sheetLink and include props.sheetSource and props.sheetLinkProof. Check layoutWarnings and revise overflow or overlap before reporting the deck ready.",
		})
		.input(patchSlidesInput)
		.output(patchSlidesResult),
	setSheetRange: oc
		.errors(revisionConflictErrors)
		.route({
			mcp: {
				tool: "set_os_sheet_range",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/sheet/range",
			summary: "Write a cell rectangle into a Tedix OS sheet output",
			description:
				"To recover saved values after previewing them with get_os_output_history, send restoreFrom with the same range and earlier revision, expectedRevision from the preview, cells: [], startRow: 0 and startColumn: 0. Saved formula results are restored as fixed values. Otherwise, write a cell rectangle, set or clear a list of choices, or hide or show rows, columns or a sheet. Set source to attach an uploaded file's exact version and PDF page, workbook range or text lines to one numeric cell. Read the original with get_os_output or get_os_output_history for its ID and revision. Send expectedRevision and cells: [] to attach without overwriting the value. Later cell corrections keep the source. For a list-only or visibility-only edit, send the expected revision, cells: [], startRow: 0 and startColumn: 0. To write a cell link, put an http, https or mailto address in the cell, or send a HYPERLINK formula with the destination and label. To turn text amounts or dates into numbers or dates, send convert instead of cells: the column is converted exactly as the Clean up columns button does, including the date format, into a new column, and the original text stays. Values that are not clear come back in conversion.unchanged with their cell and are left as entered; tell the person each cell and ask which reading is right, and do not write a guess. Cell edits keep existing lists and visibility. Rows grow with nulls up to 50,000. Columns for cell edits must already exist.",
		})
		.input(setSheetRangeInput)
		.output(setSheetRangeResult),
	downloadZip: oc
		.route({
			method: "GET",
			path: "/outputs/zip-link",
			summary: "Get a ZIP download link for workspace content",
			description: `Select files by ID, choose a folder and its subfolders, or supply only workspaceId for the whole workspace. Give the returned link to the person. Opening it rechecks their access. A whole-workspace ZIP also lists its contents and includes readable chats as Markdown and tasks as CSV. Up to ${OS_OUTPUT_ZIP_FILE_LIMIT} workspace files and ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB of content.`,
			mcp: {
				tool: "download_os_outputs_zip",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
		})
		.input(OutputZipSelectionSchema)
		.output(OutputZipLinkSchema),
	export: oc
		.route({
			method: "POST",
			path: "/outputs/{outputId}/exports",
			summary:
				"Export a Tedix OS output as PDF, PNG, Office, Markdown, HTML or CSV",
			description:
				"Export a saved revision as PDF, PNG, Office, Markdown, HTML or CSV. Downloads require an organization bearer token. PDF and PNG require Browser Rendering and fail if allowed images cannot load. Workbook CSV defaults to a ZIP of sheets.",
		})
		.route({
			mcp: { tool: "export_os_output", kind: "write", scope: "mcp:apps.write" },
		})
		.input(
			outputIdInput.extend({
				format: OsOutputExportFormatSchema,
				expectedWorkspaceId: z
					.string()
					.uuid()
					.optional()
					.describe("Require this workspace or return CONFLICT"),
				expectedRevision: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Require this saved revision or return CONFLICT"),
				sheetId: z
					.string()
					.min(1)
					.max(80)
					.optional()
					.describe("Workbook sheet to export; valid only for CSV"),
				revisionHeader: z
					.boolean()
					.optional()
					.describe(
						"Add title, revision and save time to document or sheet PDF, PNG or HTML.",
					),
				includeComments: includeOfficeComments,
				includeSuggestions: includeWordSuggestions,
				linkedSheetView: OsSlideSheetViewSchema.optional().describe(
					"Download the linked values shown in an unsaved presentation view. Requires expectedRevision and returns a private inline download instead of a saved export.",
				),
			}),
		)
		.output(
			z.object({
				/** R2 object key the export bytes were stored under. */
				key: z.string(),
				format: OsOutputExportFormatSchema,
				/** The output revision the export rendered. */
				revision: z.number().int().positive(),
				sizeBytes: z.number().int().nonnegative(),
				commentCounts: WordExportCommentCountsSchema.optional(),
				suggestionsExcluded: z.literal(true).optional(),
				url: z.string().describe("Download with an organization bearer token"),
				inline: z
					.object({
						filename: z.string(),
						mimeType: z.string(),
						base64: z.string(),
					})
					.optional(),
			}),
		),
	listComments: oc
		.route({
			mcp: {
				tool: "list_os_output_comments",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			path: "/outputs/{outputId}/comments",
			summary: "Read the comments on a file",
			description:
				"Read the comments people and agents left on passages of a document, with their answers and whether each one is resolved. A comment whose passage was deleted keeps the old text and has present false.",
		})
		.input(ListOsOutputCommentsInputSchema)
		.output(ListOsOutputCommentsResultSchema),
	addComment: oc
		.route({
			mcp: {
				tool: "add_os_output_comment",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/comments",
			summary: "Comment on a part of a file, or answer a comment",
			description:
				"Start a comment on a passage of a document, on cells of a spreadsheet or on a slide, or answer one with its threadId. The file does not change, and comments are not part of exports or public links.",
		})
		.input(AddOsOutputCommentInputSchema)
		.output(
			z.object({
				threadId: z.string(),
				commentId: z.string(),
				/** Mentioned people who cannot open the file and were not told. */
				cannotOpen: z.array(z.string()).optional(),
				/** Whether the writer can invite a person to this file. */
				canShareFile: z.boolean().optional(),
				/** Mentioned tedis that were asked; each answers in this thread. */
				tedisAsked: z
					.array(z.object({ tediId: z.string(), name: z.string() }))
					.optional(),
				/** Mentioned tedis that were not started because they cannot read the file. */
				tedisCannotOpen: z
					.array(
						z.object({
							tediId: z.string(),
							name: z.string(),
							reason: z.enum(["workspace", "file"]),
							addToWorkspaceId: z.string().optional(),
						}),
					)
					.optional(),
			}),
		),
	resolveComment: oc
		.route({
			mcp: {
				tool: "resolve_os_output_comment",
				kind: "write",
				endpointScope: "mcp:apps.write",
			},
			method: "POST",
			path: "/outputs/{outputId}/comments/resolve",
			summary: "Resolve or reopen a comment on a file",
			description:
				"Mark a comment on a document as resolved, or open it again. Its answers stay readable.",
		})
		.input(ResolveOsOutputCommentInputSchema)
		.output(z.object({ threadId: z.string(), resolved: z.boolean() })),
	deleteComment: oc
		.route({
			mcp: { hidden: true },
			method: "DELETE",
			path: "/outputs/{outputId}/comments/{commentId}",
			summary: "Delete your own comment on a file",
			description:
				"Delete a comment you wrote. The first comment of a thread can be deleted while nobody else has answered it.",
		})
		.input(DeleteOsOutputCommentInputSchema)
		.output(z.object({ deleted: z.literal(true) })),
	archive: oc
		.route({
			method: "POST",
			path: "/outputs/{outputId}/archive",
			summary: "Archive a Tedix OS output",
			description:
				"Archive one file, up to 200 selected files, or a folder and its subfolders. For a folder, read its active file count with list_workspace_output_folders before confirming. Batch and folder responses list applied changes and refusals by file ID. Restore the applied IDs to return the files to their folders. Use acknowledgeDependents only for a single file.",
		})
		.route({
			mcp: {
				tool: "archive_os_output",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			z
				.strictObject({
					outputId: z.uuid().optional(),
					outputIds: OsOutputIdsSchema.optional(),
					folder: FolderArchiveSelectionSchema.extend({
						workspaceId: z.uuid(),
					}).optional(),
					acknowledgeDependents: AcknowledgeDependentsSchema,
					expectedRevisionId: z.uuid().optional(),
				})
				.refine(
					({ outputId, outputIds, folder }) =>
						[outputId, outputIds, folder].filter(Boolean).length === 1,
					"Supply exactly one of outputId, outputIds or folder",
				)
				.refine(
					(input) =>
						!(input.acknowledgeDependents || input.expectedRevisionId) ||
						Boolean(input.outputId),
					"Confirm dependent references or an expected version on one file at a time",
				),
		)
		.output(
			z.union([OutputMutationSchema, outputBatchResult(OutputMutationSchema)]),
		),
	previewArchivedFolder: oc
		.route({
			method: "GET",
			path: "/outputs/archived-folder",
			summary: "Preview an archived folder",
			description:
				"Use the workspace ID and folderArchive.id from an archived file. Lists the readable files still in that archive, including subfolders. Pass the reviewed file IDs, revision IDs and updatedAt values to restore_os_output.",
			mcp: {
				tool: "preview_archived_folder",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(ArchivedFolderInputSchema)
		.output(ArchivedFolderPreviewSchema),
	restore: oc
		.route({
			method: "POST",
			path: "/outputs/{outputId}/restore",
			summary: "Restore an archived Tedix OS output",
			description:
				"Restore one file, up to 200 selected files, or the reviewed files from preview_archived_folder. Files keep their revisions and folder paths. Existing unrevoked share links can work again. Batch and folder responses list restored files and refusals by ID.",
		})
		.route({
			mcp: {
				tool: "restore_os_output",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(OutputRestoreSelectionSchema)
		.output(
			z.union([OutputMutationSchema, outputBatchResult(OutputMutationSchema)]),
		),
	delete: oc
		.route({
			method: "DELETE",
			path: "/outputs/{outputId}",
			summary: "Permanently delete an archived Tedix OS output",
			description:
				"Requires os:admin, an already-archived output, no retained collaboration proposals, and no unrevoked share links. Deletes its immutable semantic revisions while audit records and revoked share-link history remain independently attributable by stable id.",
		})
		.route({
			mcp: {
				tool: "delete_os_output",
				kind: "destructive",
				scope: "mcp:apps.admin",
			},
		})
		.input(
			outputIdInput.extend({
				acknowledgeDependents: AcknowledgeDependentsSchema.describe(
					"Deleting is refused while share links, open collaboration proposals, Work links or a factory schedule still point at the output; acknowledgeDependents confirms that list.",
				),
			}),
		)
		.output(
			z.object({
				deleted: z.literal(true),
				title: z.string().optional().describe("The deleted file's name."),
			}),
		),
});

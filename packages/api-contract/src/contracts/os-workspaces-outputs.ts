import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { OS_SHEET_MAX_COLUMNS } from "../utils/os-output-limits";
import { OsOutputContentPatchSchema } from "../schemas/os-output-patch";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { FactoryCardPendingRevisionSchema } from "../schemas/card-revisions";
import { AcknowledgeDependentsSchema } from "../schemas/common";
import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";
import {
	OsOutputContentInputSchema,
	OsOutputContentSchema,
	OsOutputExportFormatSchema,
	OsOutputImageInputSchema,
	OsOutputImageResultSchema,
	OsOutputImageUploadInputSchema,
	OsOutputImageUploadResultSchema,
	OsOutputFolderPathSchema,
	OsOutputKindSchema,
	OsOutputRevisionSchema,
	OsOutputSchema,
	OsOutputStatusSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { OsDocumentPatchOpSchema } from "@tedix/api-contract/schemas/os-output-document";
import { OsPresentationPatchOpSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { OsSheetCellSchema } from "@tedix/api-contract/schemas/os-output-workbook";
import { OsOutputLibraryItemSchema } from "../schemas/os-workspaces";
import {
	revisionConflictErrors,
	listLimitSchema,
	nameSchema,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

/** A patch save that touched parts someone else changed since its base. */
const patchConflictErrors = {
	CONFLICT: {
		message: "Revision conflict",
		data: z
			.object({
				expectedRevision: z.number().int(),
				currentRevision: z.number().int().nullable(),
				parts: z
					.array(z.string())
					.optional()
					.describe(
						"The parts both sides changed, as paths such as /deck/slides/slide-2/elements/title/text or /workbook/sheets/sheet-1/rows/4/2/input",
					),
			})
			.optional(),
	},
} as const;

/** One stored revision named without its content. */
const OsOutputRevisionRefSchema = z.object({
	id: z.string().uuid(),
	revision: z.number().int().positive(),
	createdAt: z.string(),
});

const outputIdInput = z.object({ outputId: z.string().uuid() });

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
				"Lists outputs whose current revision you can read. A page may be short or empty after access checks; continue with nextOffset until it is null.",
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
				/** True when another page may contain readable outputs. */
				truncated: z.boolean(),
				nextOffset: z.number().int().nonnegative().nullable(),
			}),
		),
	library: oc
		.route({
			method: "GET",
			path: "/output-library",
			summary: "List Tedix OS outputs with compact previews and provenance",
			description:
				"Returns bounded, inert previews plus canonical workspace and creator provenance. Archived workspaces do not hide their durable outputs.",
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
					"Optional output lifecycle filter; omitted returns active and archived outputs",
				),
				search: z
					.string()
					.trim()
					.max(200)
					.optional()
					.describe(
						"Case-insensitive match on the output title and the indexed excerpt of its current revision",
					),
				limit: listLimitSchema,
			}),
		)
		.output(
			z.object({
				items: z.array(OsOutputLibraryItemSchema),
				truncated: z.boolean(),
			}),
		),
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
				"Create an Output and its first revision. Match the body kind to kind. Embedded images are saved as tedix-asset references.",
		})
		.input(
			z.object({
				kind: OsOutputKindSchema,
				title: nameSchema,
				workspaceId: z
					.string()
					.uuid()
					.optional()
					.describe("Required for external coding agents"),
				content: z
					.union([
						OsOutputContentInputSchema,
						z.string().max(200_000).describe("Document Markdown"),
					])
					.optional()
					.describe(
						"Required for video. Otherwise omit for an empty body. Define sheet columns before writing cells.",
					),
				note: z.string().max(2_000).optional().describe("Revision note"),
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
		})
		.input(
			z.strictObject({
				outputId: z.uuid(),
				beforeRevision: z.coerce.number().int().positive().optional(),
				revision: z.coerce.number().int().positive().optional(),
				revisionId: z
					.uuid()
					.optional()
					.describe("Immutable revision cited in Work or a decision"),
			}),
		)
		.output(
			z.strictObject({
				revisions: z.array(
					OsOutputRevisionSchema.extend({
						content: OsOutputRevisionSchema.shape.content
							.optional()
							.describe(
								"Present for an exact revision request; history pages contain metadata only",
							),
						savedBy: z
							.strictObject({
								through: z.literal("share_link"),
								name: z.string().nullable(),
								email: z.string(),
							})
							.optional()
							.describe(
								"Present when someone invited by email saved this version through a share link: the email they confirmed and, when they are also a member of the organization, their name. Absent for every other version, and when the link has since been deleted.",
							),
						author: z
							.strictObject({
								name: z.string(),
								self: z.boolean(),
							})
							.optional()
							.describe(
								"Present when a signed-in person saved this version and is still known: their name, or their email when they have set no name, and whether they are the caller. Absent for versions an agent or an automation saved.",
							),
					}),
				),
				nextBeforeRevision: z.number().int().positive().nullable(),
				pending: z.array(FactoryCardPendingRevisionSchema),
			}),
		),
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
		})
		.input(
			outputIdInput.extend({
				workspaceId: z
					.string()
					.uuid()
					.optional()
					.describe("Read from this workspace when its ID is known"),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				currentRevision: OsOutputRevisionSchema,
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
				"Regroups an existing output under another workspace in the same organization. The output keeps its id, every revision and its creator; only its workspace changes. The caller must be able to see the target workspace (NOT_FOUND otherwise). Moving to the workspace it is already in changes nothing. A refusal names its cause: NOT_FOUND when the target workspace or the file is not there, CONFLICT only when another move of this same file is still in progress, SERVICE_UNAVAILABLE when a workspace's file storage is not ready or the move did not finish.",
		})
		.route({
			mcp: { tool: "move_os_output", kind: "write", scope: "mcp:apps.write" },
		})
		.input(
			outputIdInput.extend({
				workspaceId: z
					.string()
					.uuid()
					.describe("Workspace to move the output into"),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				previousWorkspaceId: z
					.string()
					.nullable()
					.describe("Workspace the output was grouped under before the move"),
			}),
		),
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
				"Sets the file's folder path inside its workspace; null returns it to the workspace root. Folders exist only through the files placed in them, so moving the last file out of a folder removes it.",
		})
		.input(
			outputIdInput.extend({
				folderPath: OsOutputFolderPathSchema.nullable(),
			}),
		)
		.output(z.object({ output: OsOutputSchema })),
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
		.input(z.object({ workspaceId: z.string().uuid() }).strict())
		.output(z.object({ items: z.array(z.string()) })),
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
				"Every file the folder held returns to the workspace root; no file is deleted. Returns how many files came back.",
		})
		.input(
			z.object({
				workspaceId: z.string().uuid(),
				path: OsOutputFolderPathSchema,
			}),
		)
		.output(z.object({ moved: z.number().int().nonnegative() })),
	duplicate: oc
		.route({
			method: "POST",
			summary: "Duplicate a Tedix OS output",
			description:
				'Creates a new output in the same workspace from the current revision of an existing one. The copy starts at revision 1 with its own id and its own copies of the stored images; the original and its history are unchanged. The copy keeps the source-access requirements of the revision it was made from. Without a title the copy is named after the original with " copy" added.',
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
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionSchema,
			}),
		),
	revise: oc
		.errors(revisionConflictErrors)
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
		.input(
			outputIdInput.extend({
				content: z.union([
					OsOutputContentInputSchema,
					z.string().max(200_000).describe("Document Markdown"),
				]),
				note: z.string().max(2_000).optional().describe("Revision note"),
				expectedRevisionId: z
					.string()
					.uuid()
					.optional()
					.describe("Last-read revision ID. A mismatch returns CONFLICT."),
				expectedWorkspaceId: z
					.uuid()
					.optional()
					.describe("Require this workspace while saving"),
				expectedRevision: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Revision number the caller last read"),
			}),
		)
		.output(
			z.object({
				status: z
					.enum(["saved", "unchanged"])
					.describe(
						"saved returns a new revision. unchanged returns the existing revision and saves no note.",
					),
				output: OsOutputSchema,
				revision: OsOutputRevisionSchema,
			}),
		),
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
				'Saves a change to a document, sheet or presentation by sending only the parts that changed, as operations against the revision the caller edited (baseRevision). Parts are addressed by path: a property name, `{id}` for a list item that carries an id (a slide, a slide element, a sheet tab, a column), or a position for sheet rows and cells, e.g. ["workbook","sheets",{"id":"sheet-1"},"rows",4,2]. `set` writes a part, `unset` removes a property, `arrange` reorders, adds to or removes from an id list, and `splice` replaces runs of a document\'s top-level blocks (richText.content) or of sheet rows. When newer revisions exist, the server applies the patch to the base and merges the result with the current revision: changes to different blocks, slides, slide elements or cells all land, and the save succeeds without a conflict. Changes to the same part fail as typed CONFLICT whose data.parts names them; nothing is stored then. Every successful save stores a whole new revision, so version history is unchanged. The answer carries the new revision\'s number and, as catchUp, only what the stored content has beyond what the caller sent (someone else\'s merged changes, or images the server moved out of the content): apply it to the content you sent to hold exactly what is stored. The plain copies next to a rich body (blocks, the flat sheet columns/rows, the slide outline) are rebuilt by the server and are never sent. To replace a whole body use revise; for outline-level edits by description use patchDocument or patchSlides.',
		})
		.input(
			outputIdInput.extend({
				baseRevision: z
					.number()
					.int()
					.positive()
					.describe(
						"The revision number the patch was made against: the one the caller read and edited",
					),
				patch: OsOutputContentPatchSchema,
				autosave: z
					.boolean()
					.optional()
					.describe(
						"True when an editor saves by itself shortly after an edit, rather than because someone asked. Such revisions carry a fixed note, are grouped into one activity and audit entry per burst of editing, and are thinned out of history later (one kept per ten minutes after the first hour). Leave it out for a save a person or an agent means as a version.",
					),
				expectedWorkspaceId: z
					.uuid()
					.optional()
					.describe("Require this workspace while saving"),
				note: z.string().max(2_000).optional().describe("Revision note"),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionRefSchema,
				mergedWith: z
					.number()
					.int()
					.positive()
					.nullable()
					.describe(
						"The newer revision this save was merged with; null when the base was still current",
					),
				continuesBurst: z
					.boolean()
					.describe(
						"True when this auto-save continued the caller's current burst of editing, so it added no activity or audit entry of its own",
					),
				catchUp: OsOutputContentPatchSchema.nullable().describe(
					"What the stored content has beyond the content the caller sent, as a patch against that content; null when they are the same",
				),
			}),
		),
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
		.input(
			outputIdInput.extend({
				sinceRevision: z.coerce
					.number()
					.int()
					.positive()
					.describe("The revision number the caller holds"),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionRefSchema.extend({
					createdByKind: OsCreatedByKindSchema.optional().describe(
						"Who saved the current revision: a person (user) or an agent (tedi, external_agent, service). An open editor uses it to offer undo for an agent's change",
					),
					byAgent: z
						.boolean()
						.optional()
						.describe(
							"True when an agent made the current revision: an agent saved it, or the workspace chat agent saved it on a person's behalf (createdByKind then stays user, who remains accountable). An open editor offers undo for an agent's change",
						),
				}),
				patch: OsOutputContentPatchSchema.nullable(),
				content: OsOutputContentSchema.optional().describe(
					"The whole current content, only when a patch from sinceRevision cannot be made",
				),
			}),
		),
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
				"Patch ordered document blocks. Indices follow earlier operations. Rebuilds rich text, keeps file previews and stores embedded images.",
		})
		.input(
			outputIdInput.extend({
				ops: z.array(OsDocumentPatchOpSchema).min(1).max(100),
				note: z.string().max(2_000).optional().describe("Revision note"),
				expectedRevision: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Revision number the caller last read"),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionSchema,
			}),
		),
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
				"Patch ordered slides using outlines. Indices follow earlier operations. Updates the deck and stores embedded images.",
		})
		.input(
			outputIdInput.extend({
				ops: z.array(OsPresentationPatchOpSchema).min(1).max(100),
				note: z.string().max(2_000).optional().describe("Revision note"),
				expectedRevision: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Revision number the caller last read"),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionSchema,
			}),
		),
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
				"Write a cell rectangle. Rows grow with nulls up to 50,000. Columns must already exist.",
		})
		.input(
			outputIdInput.extend({
				startRow: z.number().int().nonnegative(),
				startColumn: z.number().int().nonnegative(),
				cells: z
					.array(z.array(OsSheetCellSchema).min(1).max(OS_SHEET_MAX_COLUMNS))
					.min(1)
					.max(200),
				note: z.string().max(2_000).optional().describe("Revision note"),
				expectedRevision: z
					.number()
					.int()
					.positive()
					.optional()
					.describe("Revision number the caller last read"),
			}),
		)
		.output(
			z.object({
				output: OsOutputSchema,
				revision: OsOutputRevisionSchema,
			}),
		),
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
				url: z.string().describe("Download with an organization bearer token"),
			}),
		),
	archive: oc
		.route({
			method: "POST",
			path: "/outputs/{outputId}/archive",
			summary: "Archive a Tedix OS output",
			description:
				"Archive an Output. Use acknowledgeDependents to confirm reported references.",
		})
		.route({
			mcp: {
				tool: "archive_os_output",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			outputIdInput.extend({
				acknowledgeDependents: AcknowledgeDependentsSchema,
			}),
		)
		.output(z.object({ output: OsOutputSchema })),
	restore: oc
		.route({
			method: "POST",
			path: "/outputs/{outputId}/restore",
			summary: "Restore an archived Tedix OS output",
			description: "Reactivate an Output with its revisions and share links.",
		})
		.route({
			mcp: {
				tool: "restore_os_output",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(outputIdInput)
		.output(z.object({ output: OsOutputSchema })),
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
		.output(z.object({ deleted: z.literal(true) })),
});

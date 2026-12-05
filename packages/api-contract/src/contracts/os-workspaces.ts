import { WorkspaceFileUndoInputSchema } from "../schemas/workspace-file-action";
import {
	AgentBrowserChatDeleteInputSchema,
	AgentBrowserChatDeleteResultSchema,
	AgentBrowserChatReadInputSchema,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "../schemas/agent-browser-chat";
import {
	AvailableWorkspaceConnectionSchema,
	LinkWorkspaceConnectionsInputSchema,
	LinkWorkspaceConnectionsResultSchema,
} from "../schemas/workspace-available-connections";
import {
	OsWorkspaceChangeRecordsInputSchema,
	OsWorkspaceChangeRecordsExportSchema,
} from "../schemas/os-workspace-change-records";
import { OS_SHEET_MAX_COLUMNS } from "../utils/os-output-limits";
import { OsOutputContentPatchSchema } from "../schemas/os-output-patch";
import "@orpc/openapi/extensions/route";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import { FactoryCardPendingRevisionSchema } from "../schemas/card-revisions";
import {
	WorkspaceFileMetadataSchema,
	WorkspaceChatFileInputSchema,
	WorkspaceChatFileLocationSchema,
	WorkspaceFileReferenceSchema,
	WorkspaceFilePartSchema,
} from "../schemas/workspace-files";
import {
	BlueprintApplyInputSchema,
	BlueprintApplyReceiptSchema,
} from "../schemas/blueprint-provisioning";
import {
	AcknowledgeDependentsSchema,
	JsonValueSchema,
} from "../schemas/common";
import { ApprovalModeSchema } from "../schemas/workspace-agent-access";
import {
	OsInspectableWorkspaceSchema,
	OsWorkspaceInspectionRecordSchema,
	OsWorkspaceInspectionStartInputSchema,
	OsWorkspaceInspectionStartSchema,
} from "../schemas/os-workspace-inspections";
import {
	WorkspaceActivityItemSchema,
	WorkspaceChangeKindSchema,
} from "../schemas/workspace-feed";
import { ExecutionRequirementSchema } from "../schemas/execution-evidence";
import {
	AppRuntimeCodeSchema,
	AppRuntimeFilesSha256Schema,
	AppRuntimeFilesSchema,
} from "../schemas/os-app-runtime";
import {
	OsCreatedByKindSchema,
	OsBlueprintDefinitionSchema,
	OsBlueprintGadgetSchema,
	OsBlueprintResourceBindingSchema,
	OsBlueprintPreflightSchema,
	OsBlueprintExportSchema,
	OsBlueprintRevisionSchema,
	OsBlueprintSchema,
	OsBlueprintStatusSchema,
	OsBlueprintUpgradeReportSchema,
	OsBlueprintAppUpdatePreviewSchema,
	OsBlueprintAppUpdateDraftInputSchema,
	OsBlueprintAppUpdateDraftResultSchema,
	OsWorkspaceBlueprintDecisionSchema,
	WorkspaceConversationChargesInputSchema,
	WorkspaceConversationChargesSchema,
	OsGadgetExecutionSchema,
	OsGadgetExecutionStatusSchema,
	OsGadgetExecutionOutputCopySchema,
	OsGadgetExecutionOutputCutoverSchema,
	OsGadgetExportDescriptorSchema,
	OsGadgetManifestWriteSchema,
	OsGadgetRevisionSchema,
	OsArchivedPurgeInputSchema,
	OsArchivedPurgeResultSchema,
	OsDocumentPatchOpSchema,
	OsPresentationPatchOpSchema,
	OsGadgetSchema,
	OsGadgetStatusSchema,
	OsCollaborationDocumentTypeSchema,
	OsCollaborationProposalSchema,
	OsCollaborationProposalStatusSchema,
	OsCollaborationSourceKindSchema,
	OsOutputContentInputSchema,
	OsOutputContentSchema,
	OsOutputExportFormatSchema,
	OsOutputImageInputSchema,
	OsOutputImageResultSchema,
	OsOutputImageUploadInputSchema,
	OsOutputImageUploadResultSchema,
	OsOutputKindSchema,
	OsOutputLibraryItemSchema,
	OsOutputRevisionSchema,
	OsOutputSchema,
	OsOutputStatusSchema,
	OsSheetCellSchema,
	OsWorkspaceSchema,
	OsWorkspacePreferenceSchema,
	OsWorkspacePdfReadSchema,
	OsWorkspaceDriveFileInputSchema,
	OsWorkspaceDriveListInputSchema,
	OsWorkspaceDriveListResultSchema,
	OsWorkspaceDriveReadSchema,
	OsWorkspaceProjectSchema,
	OsWorkspaceProjectStatusSchema,
	OsWorkspaceWorkOfferProjectsSchema,
	OsWorkspaceResourceSchema,
	OsWorkspaceResourceSelectionSchema,
	OsWorkspaceResourceSlotSchema,
	OsWorkspaceResourceStatusSchema,
	OsWorkspaceStatusSchema,
	OsWorkspaceAppSearchItemSchema,
	WorkspaceRecoveryDrillInputSchema,
	WorkspaceRecoveryDrillResultSchema,
	OsWorkspaceVisibilitySchema,
	OsConversationAddressSchema,
	DeclineOsConversationMoveInputSchema,
	MoveOsConversationInputSchema,
	MoveOsConversationResultSchema,
	OsConversationMoveTargetsSchema,
	OS_WORKSPACE_ICON_CONTENT_TYPES,
	OS_WORKSPACE_ICON_MAX_BYTES,
} from "../schemas/os-workspaces";
import {
	AllowWorkspaceSchedulePersonalReadResultSchema,
	LinkWorkspaceFactorySkillsInputSchema,
	LinkWorkspaceFactorySkillsResultSchema,
	LinkWorkspaceSkillInputSchema,
	LinkWorkspaceSkillResultSchema,
	OsWorkspaceScheduleSchema,
	PersonalAccessLevelSchema,
	RunWorkspaceSkillNowInputSchema,
	RunWorkspaceSkillNowResultSchema,
	SetWorkspacePersonalAccessResultSchema,
	UnlinkWorkspaceSkillResultSchema,
} from "../schemas/os-workspace-schedules";

/**
 * Tedix OS workspace domain: workspaces contain gadgets, gadgets carry
 * immutable revisions and governed execution receipts, and blueprints template
 * whole workspaces. D1 tables `os_workspaces` / `os_gadgets` /
 * `os_gadget_revisions` / `os_gadget_executions` / `os_blueprints` /
 * `os_blueprint_revisions` are canonical.
 *
 * Internal + MCP projection only — no REST publication. All path ids are
 * UUIDs, never slugs. Revision writes are optimistic-concurrency guarded:
 * passing `expectedRevision` turns the write into a compare-and-swap, and a
 * lost swap surfaces as the typed `CONFLICT` error carrying the revision the
 * store actually holds.
 */

const revisionConflictErrors = {
	CONFLICT: {
		message: "Revision conflict",
		data: z
			.object({
				expectedRevision: z.number().int(),
				currentRevision: z
					.number()
					.int()
					.nullable()
					.describe(
						"Latest persisted revision at conflict time; null when no revision exists yet",
					),
			})
			.optional()
			.describe(
				"Present when an expectedRevision compare-and-swap lost against a concurrent revision write",
			),
	},
} as const;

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

const listLimitSchema = z.number().int().min(1).max(200).default(50);

/**
 * Instantiation refuses when a DEFINITIONAL dependency (a pinned skill, policy
 * pack, model/runtime constraint, layout, or output declaration) cannot resolve
 * to its exact pin in the caller's organization. The error carries the whole
 * preflight envelope so the caller sees which pin failed and why, without a
 * second round trip.
 */
const preflightBlockedErrors = {
	UNPROCESSABLE_CONTENT: {
		message: "Blueprint dependency preflight blocked instantiation",
		data: z
			.object({ preflight: OsBlueprintPreflightSchema })
			.optional()
			.describe(
				"Present when a pinned dependency failed to resolve; nothing was created",
			),
	},
} as const;

/**
 * Catalog visibility of a blueprint: `org` keeps it private to its
 * organization; `catalog` lists a PUBLISHED blueprint in the
 * cross-organization gallery.
 */
export const OsBlueprintVisibilitySchema = z.enum(["org", "catalog"]);
export type OsBlueprintVisibility = z.infer<typeof OsBlueprintVisibilitySchema>;

/** Blueprint wire shape including catalog visibility (D1 `os_blueprints.visibility`). */
export const OsBlueprintWithVisibilitySchema = OsBlueprintSchema.extend({
	visibility: OsBlueprintVisibilitySchema.describe(
		"Catalog visibility: `catalog` lists the published blueprint in the cross-organization gallery; `org` keeps it private",
	),
});
export type OsBlueprintWithVisibility = z.infer<
	typeof OsBlueprintWithVisibilitySchema
>;

/**
 * One cross-organization gallery listing. These fields are the ONLY blueprint
 * data that crosses the organization boundary — no definition, no creator
 * identity, no revision ids.
 */
export const OsBlueprintGalleryItemSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	description: z
		.string()
		.nullable()
		.describe("Operator-facing summary; null when never set"),
	gadgetCount: z
		.number()
		.int()
		.nonnegative()
		.describe("App count declared by the published revision's definition"),
	previewApps: z
		.array(z.object({ name: z.string() }).strict())
		.max(6)
		.describe(
			"The first apps the blueprint installs, in declared order, for the card preview; the same names its landing page lists",
		),
	organizationName: z
		.string()
		.describe("Display name of the organization that published the blueprint"),
	publishedAt: z
		.string()
		.nullable()
		.describe("When the served revision was published"),
	featured: z
		.boolean()
		.describe("True when a platform admin added it to the Featured set"),
});
export type OsBlueprintGalleryItem = z.infer<
	typeof OsBlueprintGalleryItemSchema
>;

/**
 * What one gallery blueprint's landing page shows, and the ONLY shape the
 * signed-out public read returns. Strict: no organization id or name, no
 * creator, no revision or skill ids, no app source, no policy or steward pins.
 * The "needs" lists name what an installer must connect or bring, nothing an
 * installer could use against the publishing organization.
 */
export const OsBlueprintPublicPageSchema = z
	.object({
		id: z.string().uuid(),
		name: z.string(),
		description: z.string().nullable(),
		publishedAt: z.string().nullable(),
		featured: z.boolean(),
		apps: z
			.array(z.object({ name: z.string() }).strict())
			.describe("Apps the blueprint installs"),
		needs: z
			.object({
				connections: z
					.array(z.object({ providerId: z.string() }).strict())
					.describe("Connected accounts the installer must provide"),
				resources: z
					.array(
						z.object({ label: z.string(), providerId: z.string() }).strict(),
					)
					.describe("Concrete resources the installer picks"),
				skills: z
					.array(z.object({ slug: z.string() }).strict())
					.describe("Skills that must exist in the installing organization"),
				outputs: z
					.array(z.object({ title: z.string(), kind: z.string() }).strict())
					.describe("Deliverables the apps produce"),
			})
			.strict(),
	})
	.strict();
export type OsBlueprintPublicPage = z.infer<typeof OsBlueprintPublicPageSchema>;

/** The signed-in landing page: the public page plus the publisher's display name. */
export const OsBlueprintGalleryPageSchema = OsBlueprintPublicPageSchema.extend({
	organizationName: z
		.string()
		.describe("Display name of the organization that published the blueprint"),
});
export type OsBlueprintGalleryPage = z.infer<
	typeof OsBlueprintGalleryPageSchema
>;

/**
 * A catalog blueprint that adds one app to an existing workspace: the gallery
 * item fields plus the app's manifest and source and the sheet slots it reads.
 * Served only for single-app, sheet-only templates, so no skill, connection,
 * policy, provisioning or factory detail crosses the organization boundary.
 */
export const OsBlueprintGalleryStarterSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	description: z.string().nullable(),
	organizationName: z
		.string()
		.describe("Display name of the organization that published the blueprint"),
	featured: z.boolean(),
	publishedAt: z.string().nullable(),
	app: OsBlueprintGadgetSchema,
	resources: z
		.array(z.object({ slot: z.string(), label: z.string() }).strict())
		.describe("Workspace sheet slots the app reads, in declared order"),
});
export type OsBlueprintGalleryStarter = z.infer<
	typeof OsBlueprintGalleryStarterSchema
>;

const workspaceIdInput = z.object({ workspaceId: z.string().uuid() });
const gadgetIdInput = workspaceIdInput.extend({
	gadgetId: z.string().uuid(),
});
const blueprintIdInput = z.object({ blueprintId: z.string().uuid() });
const executionIdInput = gadgetIdInput.extend({
	executionId: z.string().uuid(),
});
const outputIdInput = z.object({ outputId: z.string().uuid() });
const proposalIdInput = z.object({ proposalId: z.string().uuid() });

const proposalDecisionInput = proposalIdInput.extend({
	expectedSequence: z.number().int().nonnegative(),
	rationale: z
		.string()
		.trim()
		.min(1)
		.max(4000)
		.describe("Auditable reason for the acceptance, rejection, or merge"),
	evidenceRefs: z.array(z.string().min(1).max(1024)).max(100).default([]),
});

const nameSchema = z.string().trim().min(1).max(120);
const descriptionSchema = z
	.string()
	.max(2000)
	.optional()
	.describe("Optional operator-facing summary; stored null when omitted");

const workspaceUpdateSchema = z
	.object({
		workspaceId: z.string().uuid(),
		name: nameSchema
			.optional()
			.describe(
				"Updated operator-facing name; optional for description-only changes",
			),
		description: z
			.string()
			.max(2000)
			.nullable()
			.optional()
			.describe("Updated operator-facing summary; null clears it"),
		visibility: OsWorkspaceVisibilitySchema.optional().describe(
			"private makes the calling member the only owner; org shares it with every member again. Only the owner (or, for an org workspace, its creator) may change it",
		),
		ownerUserId: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Give the workspace to this member (their user id) as a private workspace; send with visibility private. Allowed for its current owner (or an org workspace's creator), and for an organization admin giving an org workspace to another active member. Afterwards only that member sees it",
			),
	})
	.refine(
		(input) =>
			input.name !== undefined ||
			input.description !== undefined ||
			input.visibility !== undefined ||
			input.ownerUserId !== undefined,
		{
			message:
				"Supply a workspace name, description, visibility or owner to update",
		},
	);

export const osWorkspacesContract = oc
	.route({ tags: ["os-workspaces"], prefix: "/os-workspaces" })
	.errors(baseErrors)
	.router({
		workspaces: oc.router({
			rehearseStorageRecovery: oc
				.route({
					method: "POST",
					path: "/workspaces/storage-recovery-drill",
					summary:
						"Rehearse workspace SQLite, document, execution receipt, and app state mutation recovery in a disposable EU fixture",
					description:
						"Machine-agent only. Use one drill ID for prepare, restore and verify. Restore restarts the disposable object, so the verification call determines whether it succeeded. No existing workspace can be targeted.",
				})
				.input(WorkspaceRecoveryDrillInputSchema)
				.output(WorkspaceRecoveryDrillResultSchema),
			conversationCharges: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/conversation-charges",
					summary:
						"Read a workspace conversation's settled credits for the current billing period",
				})
				.input(WorkspaceConversationChargesInputSchema)
				.output(WorkspaceConversationChargesSchema),
			changeRecords: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/change-records",
					summary: "List and count workspace change records",
					description:
						"Read the binding-call ledger for a time range and return a JSON export page plus the full range count. Follow nextAfterSequence with the same range to export remaining records. Requires active membership and workspace read access.",
				})
				.input(OsWorkspaceChangeRecordsInputSchema)
				.output(OsWorkspaceChangeRecordsExportSchema),
			undoFileAction: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/file-actions/{approvalId}/undo",
					summary: "Undo a workspace chat file action",
				})
				.input(WorkspaceFileUndoInputSchema)
				.output(z.object({ undone: z.literal(true) })),
			list: oc
				.route({
					method: "GET",
					path: "/workspaces",
					summary: "List Tedix OS workspaces",
				})
				.input(
					z.object({
						status: OsWorkspaceStatusSchema.optional().describe(
							"Filter by lifecycle status; omitted returns all statuses",
						),
						search: z
							.string()
							.trim()
							.max(200)
							.optional()
							.describe(
								"Case-insensitive substring match on the workspace's name and description, applied before pagination so the result is not limited to the loaded page",
							),
						limit: listLimitSchema,
						offset: z.number().int().min(0).default(0),
					}),
				)
				.output(
					z.object({
						items: z.array(OsWorkspaceSchema),
						/** True when more rows exist beyond `limit`. */
						truncated: z.boolean(),
					}),
				),
			activity: oc
				.route({
					method: "GET",
					path: "/workspace-activity",
					summary: "List recent changes across workspaces",
					description:
						"Recent writes inside workspaces (outputs, runs, artifacts, memory, chat) as the core projection holds them, newest first. Reads the projection only; no workspace is contacted.",
				})
				.input(
					z.object({
						workspaceId: z
							.string()
							.uuid()
							.optional()
							.describe("Only changes inside this workspace"),
						kinds: z
							.array(WorkspaceChangeKindSchema)
							.max(5)
							.optional()
							.describe("Only these change kinds; omitted returns every kind"),
						limit: listLimitSchema,
						before: z
							.string()
							.optional()
							.describe(
								"Keyset cursor from the previous page's `next`; omitted starts at the newest change",
							),
					}),
				)
				.output(
					z.object({
						items: z.array(WorkspaceActivityItemSchema),
						coverage: z.literal("recorded_only"),
						/** Cursor for the next page; null when this page is the last. */
						next: z.string().nullable(),
					}),
				),
			create: oc
				.route({
					method: "POST",
					path: "/workspaces",
					summary: "Create a Tedix OS workspace",
				})
				.input(
					z.object({
						name: nameSchema,
						description: descriptionSchema,
						visibility: OsWorkspaceVisibilitySchema.optional().describe(
							"private: only you (and your own tedis and agents) can see it; default org",
						),
					}),
				)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			personal: oc
				.route({
					method: "POST",
					path: "/workspaces/personal",
					summary: "Read or create the calling member's own private workspace",
					description:
						"Returns the member's private workspace, where their chats with a tedi run and where outputs of chats without a workspace go. With create true it is made once when the member has none; otherwise a member without one gets null.",
				})
				.input(
					z.object({
						create: z.boolean().default(false),
						defaultChats: z
							.boolean()
							.optional()
							.describe(
								"Use the private Chats workspace that opens each fresh /chat draft.",
							),
					}),
				)
				.output(
					z.object({
						workspace: OsWorkspaceSchema.nullable(),
						/** True when this call made the workspace. */
						created: z.boolean(),
						choices: z
							.array(OsWorkspaceSchema)
							.describe(
								"The member's private workspaces nobody else can open, oldest first: the ones choosePersonal accepts.",
							),
					}),
				),
			choosePersonal: oc
				.route({
					method: "POST",
					path: "/workspaces/personal/choose",
					summary: "Choose the private workspace new chats run in",
					description:
						"Makes one of the member's own private workspaces the one their new chats run in and where outputs of chats without a workspace go. It must be active, private and opened by nobody else; once it is shared or archived, the oldest qualifying workspace is used again.",
				})
				.input(z.object({ workspaceId: z.uuid() }))
				.output(z.object({ workspace: OsWorkspaceSchema })),
			createFromConversation: oc
				.route({
					method: "POST",
					path: "/workspaces/from-conversation",
					summary: "Save a Home conversation as a Tedix OS workspace",
					description:
						"Creates a workspace from a Home conversation that has none, moves the outputs that conversation created into it (unless they were already placed in another workspace), and links the conversation to it. When one member saves it, the workspace is private to that member. A taken name gets a short suffix.",
				})
				.input(
					z.object({
						conversationId: z.string().min(1).max(200),
						name: nameSchema,
						description: descriptionSchema,
					}),
				)
				.output(
					z.object({
						workspace: OsWorkspaceSchema,
						movedOutputIds: z.array(z.string()),
					}),
				),
			get: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}",
					summary: "Get a Tedix OS workspace",
				})
				.input(workspaceIdInput)
				.output(
					z.object({
						workspace: OsWorkspaceSchema,
						url: z.string().url().nullable(),
					}),
				),
			update: oc
				.route({
					method: "PATCH",
					path: "/workspaces/{workspaceId}",
					summary: "Update Tedix OS workspace metadata",
					description:
						"Renames a workspace, changes its operator-facing description, and/or makes it private to the calling member (or shares it with the organization again). Workspace identity, tenant ownership, provenance, and lifecycle status are immutable through this verb.",
				})
				.input(workspaceUpdateSchema)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			setIcon: oc
				.route({
					method: "PUT",
					path: "/workspaces/{workspaceId}/icon",
					summary: "Set a Tedix OS workspace icon",
					description:
						"Uploads an image shown instead of the workspace's initials and replaces any earlier icon. Accepts PNG, JPEG, WebP or SVG up to 1 MB, sent as base64. The bytes must match the declared type; an SVG containing scripts, event handlers, external references or embedded HTML is rejected. Needs the right to edit the workspace.",
				})
				.input(
					workspaceIdInput.extend({
						contentType: z
							.enum(OS_WORKSPACE_ICON_CONTENT_TYPES)
							.describe("The image's type"),
						fileData: z
							.string()
							.min(1)
							.max(Math.ceil(OS_WORKSPACE_ICON_MAX_BYTES / 3) * 4)
							.describe(
								"The image bytes, base64-encoded (at most 1 MB decoded)",
							),
					}),
				)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			removeIcon: oc
				.route({
					method: "DELETE",
					path: "/workspaces/{workspaceId}/icon",
					summary: "Remove a Tedix OS workspace icon",
					description:
						"Removes the workspace's icon so it shows its initials again. Removing when none is set returns the workspace unchanged. Needs the right to edit the workspace.",
				})
				.input(workspaceIdInput)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			setDefaultTedi: oc
				.route({
					method: "PUT",
					path: "/workspaces/{workspaceId}/default-tedi",
					summary: "Set the tedi that answers when nobody is picked",
					description:
						"Names the tedi that answers a person's chat message in this workspace when they pick nobody, or clears it so the workspace agent answers. Needs build access to the workspace. The tedi must be active and one the caller may pick: an organization tedi or the caller's own personal tedi.",
				})
				.input(
					workspaceIdInput.extend({
						tediId: z
							.string()
							.min(1)
							.max(200)
							.nullable()
							.describe("The tedi to answer by default; null clears it"),
					}),
				)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			setAgentAccess: oc
				.route({
					method: "PUT",
					path: "/workspaces/{workspaceId}/agent-access",
					summary: "Set what the agent and tedis may do in a workspace",
					description:
						"Sets whether the agent and tedis may use the computer of the person who sent a chat message, and the loosest approval mode members may pick in the workspace's chat. Leave a field out to keep it; null returns it to the default, which follows the workspace's visibility. Needs build access to the workspace.",
				})
				.input(
					workspaceIdInput.extend({
						machineAccess: z
							.boolean()
							.nullable()
							.optional()
							.describe(
								"Let the agent and tedis use the sender's computer; null for the default",
							),
						highestApprovalMode: ApprovalModeSchema.nullable()
							.optional()
							.describe(
								"The loosest mode members may pick; null for the default",
							),
					}),
				)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			archive: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/archive",
					summary: "Archive a Tedix OS workspace",
					description:
						"Archiving is refused while installations, share links, open collaboration proposals or factory schedules still point at the workspace; acknowledgeDependents confirms that list.",
				})
				.input(
					workspaceIdInput.extend({
						acknowledgeDependents: AcknowledgeDependentsSchema,
					}),
				)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			restore: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/restore",
					summary: "Restore an archived Tedix OS workspace",
					description:
						"Returns an archived workspace to active. Archiving changes only the workspace's own status, so its apps, outputs, resources and preferences come back as they were. Names stay reserved while archived, so a restore cannot collide with another workspace. Restoring an active workspace returns it unchanged.",
				})
				.input(workspaceIdInput)
				.output(z.object({ workspace: OsWorkspaceSchema })),
			delete: oc
				.route({
					method: "DELETE",
					path: "/workspaces/{workspaceId}",
					summary: "Permanently delete an archived Tedix OS workspace",
					description:
						"Requires os:admin, an already-archived workspace, no retained collaboration proposals, and no unrevoked share links. Cascades its apps; outputs and immutable execution/audit evidence deliberately survive by stable id.",
				})
				.input(
					workspaceIdInput.extend({
						acknowledgeDependents: AcknowledgeDependentsSchema.describe(
							"Deleting is refused while installations, share links, open collaboration proposals, projects, apps or a factory schedule still point at the workspace; acknowledgeDependents confirms that list.",
						),
					}),
				)
				.output(z.object({ deleted: z.literal(true) })),
			purgeArchived: oc
				.route({
					method: "POST",
					path: "/archived-items/purge",
					summary:
						"Permanently delete archived Tedix OS workspaces, outputs and conversations in bulk",
					description:
						"Requires os:admin; conversations also need the right to delete Home conversations. Applies the same rules as deleting one item at a time and never forces an item: a workspace must be archived, visible to the caller, with no partner app installation, no retained collaboration proposals and no unrevoked share links; an output must be archived, visible, with no retained collaboration proposals and no unrevoked share links; a conversation must be archived or deleted, not pinned, not the main Home thread, without a queued or running turn, and editable by the caller. Items that fail a rule are skipped and counted by reason. dryRun defaults to true and deletes nothing. Each call stops at a work or time budget and reports what is left in `remaining`. An approved call that stops at its budget continues on its own under the same approval, after the last item it examined, until everything it covers is checked, it stops making progress, or the approval expires; the approval request shows the running totals.",
				})
				.input(OsArchivedPurgeInputSchema)
				.output(OsArchivedPurgeResultSchema),
			previewArchivedCleanup: oc
				.route({
					method: "POST",
					path: "/archived-items/cleanup-preview",
					summary:
						"Preview which archived Tedix OS workspaces, outputs and conversations a purge would delete",
					description:
						"Read-only. Runs the same checks as purgeArchived with dryRun forced on and deletes nothing, so it needs no approval. Requires os:admin; conversations also need the right to delete Home conversations. Returns eligible and skipped counts by reason, sample ids, and `remaining` when the work or time budget stopped the check early.",
				})
				.input(OsArchivedPurgeInputSchema.omit({ dryRun: true }))
				.output(OsArchivedPurgeResultSchema),
			previewBlueprintUpgrade: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/blueprint-upgrade",
					summary: "Preview a blueprint upgrade for a Tedix OS workspace",
					description:
						"Read-only compatibility report between the revision the workspace is PINNED to and a candidate revision of the same blueprint (its current revision by default). It resolves three preflights against the CALLER's organization — the stored instantiation envelope, the pinned revision re-resolved now, and the candidate resolved now — and diffs them in the platform's single preflight vocabulary, so requirement drift under an unchanged pin is reported as drift rather than blamed on the upgrade. Nothing is written and no authority is minted. A hand-created workspace, or one whose source blueprint no longer exists in this organization, fails BAD_REQUEST rather than reporting a comparison it could not make.",
				})
				.input(
					workspaceIdInput
						.extend({
							candidateRevisionId: z
								.string()
								.uuid()
								.optional()
								.describe(
									"Revision of the workspace's source blueprint to evaluate; defaults to that blueprint's current revision",
								),
							tediId: z
								.string()
								.uuid()
								.optional()
								.describe(
									"Tedi whose runtime profile model/runtime compatibility resolves against; without it a declared runtime requirement resolves `missing` on BOTH sides, never assumed satisfied",
								),
						})
						.strict(),
				)
				.output(z.object({ report: OsBlueprintUpgradeReportSchema })),
			decideBlueprintUpgrade: oc
				.errors(preflightBlockedErrors)
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/blueprint-upgrade",
					summary: "Apply or explicitly stay pinned on a blueprint upgrade",
					description:
						"Records the operator's explicit decision about a named candidate revision, backed by the same report previewBlueprintUpgrade returns (it is re-resolved here, so the recorded evidence is never stale). `stay_pinned` changes no pin and no app — it writes the decision, which is what separates a reviewed workspace from an unreviewed one. `apply` re-pins the workspace and reconciles its apps in ONE D1 batch: apps the candidate adds are created at revision 1, apps whose manifest changed get an appended revision, apps the candidate drops are archived, and the workspace keeps the revision it left as its rollback reference together with the preflight envelope recorded there. Every write in the batch is fenced on the pin the decision was computed against, so a concurrent apply fails CONFLICT with nothing half-written. An apply whose candidate has an unresolvable definitional pin fails UNPROCESSABLE_CONTENT carrying the preflight; staying pinned is always allowed, since a blocked candidate is exactly when an operator chooses to stay.",
				})
				.input(
					workspaceIdInput.extend({
						decision: z
							.enum(["apply", "stay_pinned"])
							.describe("The explicit choice being recorded"),
						candidateRevisionId: z
							.string()
							.uuid()
							.describe(
								"The revision reviewed. Required: a decision names what was looked at",
							),
						reason: z
							.string()
							.max(2000)
							.optional()
							.describe("Operator's stated reason, recorded with the decision"),
						tediId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Tedi to resolve model/runtime compatibility against; required in practice whenever the candidate declares runtime requirements",
							),
					}),
				)
				.output(
					z.object({
						workspace: OsWorkspaceSchema,
						/** The report the decision was recorded against. */
						report: OsBlueprintUpgradeReportSchema,
						decision: OsWorkspaceBlueprintDecisionSchema,
					}),
				),
		}),
		workspacePreferences: oc.router({
			list: oc
				.route({
					method: "GET",
					path: "/workspace-preferences",
					summary: "List personal Tedix OS workspace preferences",
					description:
						"Returns presentation-only favorite and recency metadata for the current user. Workspace ownership and lifecycle remain authoritative in os_workspaces.",
				})
				.input(z.object({}))
				.output(z.object({ items: z.array(OsWorkspacePreferenceSchema) })),
			setFavorite: oc
				.route({
					method: "PUT",
					path: "/workspaces/{workspaceId}/favorite",
					summary: "Set a personal workspace favorite",
				})
				.input(workspaceIdInput.extend({ favorite: z.boolean() }))
				.output(z.object({ preference: OsWorkspacePreferenceSchema })),
			touch: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/touch",
					summary: "Record a personal workspace visit",
				})
				.input(workspaceIdInput)
				.output(z.object({ preference: OsWorkspacePreferenceSchema })),
		}),
		resources: oc.router({
			availableConnections: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/resources/available-connections",
					summary: "List the signed-in person's connection choices",
				})
				.input(workspaceIdInput)
				.output(z.array(AvailableWorkspaceConnectionSchema)),
			linkConnections: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/resources/link-connections",
					summary: "Add selected connected accounts to a workspace",
				})
				.input(LinkWorkspaceConnectionsInputSchema)
				.output(LinkWorkspaceConnectionsResultSchema),
			requestFileUpload: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/files/upload",
					summary: "Request a workspace file upload",
					description:
						"Upload a file up to 200 MiB without base64. PUT each slice to its signed URL in order, then pass the part receipts to confirmFileUpload, or to confirmChatFileUpload when chatOnly is set. URLs expire after 15 minutes.",
				})
				.input(
					WorkspaceFileMetadataSchema.extend({
						workspaceId: z.uuid(),
						chatOnly: z.literal(true).optional(),
					}),
				)
				.output(
					z.object({
						resourceId: z.uuid(),
						expiresAt: z.iso.datetime(),
						partSize: z.number(),
						parts: z.array(
							z.object({
								partNumber: z.number(),
								url: z.url(),
								size: z.number(),
							}),
						),
					}),
				),
			confirmFileUpload: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/files/confirm",
					summary: "Confirm a workspace file upload",
					description:
						"Checks uploaded size and creates the workspace Resource that retains the file. Pass document to also publish a previewable document Output atomically. Safe to retry with the same resourceId and part receipts.",
				})
				.input(
					WorkspaceFileReferenceSchema.extend({
						parts: z.array(WorkspaceFilePartSchema).min(1).max(25),
						document: z
							.boolean()
							.optional()
							.describe(
								"Also publish a previewable document Output in the workspace Files library. Omitted keeps the file on the resource alone.",
							),
					}),
				)
				.output(
					z.object({
						resource: OsWorkspaceResourceSchema,
						outputId: z.uuid().optional(),
					}),
				),
			confirmChatFileUpload: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/chat-files/confirm",
					summary: "Confirm an upload for a workspace chat",
				})
				.input(
					WorkspaceFileReferenceSchema.extend({
						parts: z.array(WorkspaceFilePartSchema).min(1).max(25),
					}),
				)
				.output(WorkspaceFileMetadataSchema.extend({ resourceId: z.uuid() })),
			saveChatFile: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/chat-files/save",
					summary: "Save a chat attachment to workspace Files",
				})
				.input(WorkspaceChatFileInputSchema)
				.output(z.object({ outputId: z.uuid() })),
			getFile: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/files/{resourceId}",
					summary: "Get an authenticated workspace file preview",
					description:
						"Returns a five-minute URL. Every byte request also requires the caller's session or bearer credential and rechecks workspace access. Never a public share link.",
				})
				.input(
					WorkspaceFileReferenceSchema.extend({
						chat: WorkspaceChatFileLocationSchema.optional(),
					}),
				)
				.output(
					WorkspaceFileMetadataSchema.extend({
						url: z.string(),
						expiresAt: z.iso.datetime(),
					}),
				),
			list: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/resources",
					summary: "List external resources selected for a Workspace",
					description:
						"Returns non-secret provider object references. Connection credentials remain canonical in the MCP gateway and are never returned here.",
				})
				.input(
					workspaceIdInput.extend({
						status: OsWorkspaceResourceStatusSchema.optional().describe(
							"Filter by lifecycle status; omitted returns active and removed references",
						),
						limit: listLimitSchema,
					}),
				)
				.output(
					z.object({
						items: z.array(OsWorkspaceResourceSchema),
						truncated: z.boolean(),
					}),
				),
			create: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/resources",
					summary: "Add a concrete external resource to a Workspace",
					description:
						"Stores only a provider reference and required connection scope. It does not create, copy, or persist a provider credential.",
				})
				.input(
					workspaceIdInput.extend({
						selection: OsWorkspaceResourceSelectionSchema,
						slot: OsWorkspaceResourceSlotSchema.optional().describe(
							"Named resource slot, unique within the Workspace; omit for an unassigned resource",
						),
					}),
				)
				.output(z.object({ resource: OsWorkspaceResourceSchema })),
			listDriveFiles: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/resources/{resourceId}/drive-files",
					summary: "List files directly inside a connected Drive folder",
					description:
						"Lists only direct children of the attached folder using its authorized connection. Folder access is rechecked on every call.",
				})
				.input(OsWorkspaceDriveListInputSchema.extend(workspaceIdInput.shape))
				.output(OsWorkspaceDriveListResultSchema),
			readDriveFile: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/resources/{resourceId}/drive-file",
					summary: "Read a byte range of a connected Drive file",
					description:
						"Reads an attached file or a direct child of an attached folder. Returns at most 8192 bytes as base64. Native Google files are exported before slicing. Pass expectedVersion on subsequent ranges; a changed version fails CONFLICT. No bytes or credentials are persisted.",
				})
				.input(OsWorkspaceDriveFileInputSchema.extend(workspaceIdInput.shape))
				.output(z.object({ read: OsWorkspaceDriveReadSchema })),
			readPdf: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/resources/{resourceId}/pdf",
					summary: "Read pages from an exact Workspace-bound PDF",
					description:
						"Reads the current provider file through its scoped connection and returns bounded, page-numbered text with a content hash. The attached resource reference alone does not grant provider access.",
				})
				.input(
					workspaceIdInput.extend({
						resourceId: z.string().uuid(),
						pageStart: z.number().int().min(1).max(1000).default(1),
						pageLimit: z.number().int().min(1).max(2).default(1),
						charOffset: z.number().int().min(0).max(200000).default(0),
					}),
				)
				.output(z.object({ pdf: OsWorkspacePdfReadSchema })),
			get: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/resources/{resourceId}",
					summary: "Get one Workspace resource reference",
				})
				.input(workspaceIdInput.extend({ resourceId: z.string().uuid() }))
				.output(z.object({ resource: OsWorkspaceResourceSchema })),
			startRepositoryWork: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/resources/{resourceId}/repository-work",
					summary: "Prepare governed work for a Workspace repository",
					description:
						"Creates or reuses one accepted canonical Work Item linked to an active Workspace project. The returned dispatch is submitted through Home/kernel; repository credentials remain in the canonical connection and GitHub App authorities.",
				})
				.input(
					workspaceIdInput
						.extend({
							resourceId: z.string().uuid(),
							expectedUpdatedAt: z.string().min(1),
							projectId: z.string().uuid(),
							tediId: z.string().uuid(),
							task: z.string().trim().min(1).max(200),
							outcome: z.string().trim().min(1).max(2000),
							idempotencyKey: z.string().uuid(),
						})
						.strict(),
				)
				.output(
					z
						.object({
							workItemId: z.string().uuid(),
							dispatch: z
								.object({
									content: z.string(),
									delegateToTediId: z.string().uuid(),
									idempotencyKey: z.string().uuid(),
									metadata: z
										.object({
											executionRequirement: ExecutionRequirementSchema,
											needsEmbodiedSurface: z.literal(true),
											repository: z
												.object({
													repositoryId: z.number().int().positive(),
													fullName: z.string(),
													installationId: z.number().int().positive(),
													providerId: z.literal("github"),
													resourceId: z.string().uuid(),
												})
												.strict(),
											workItemId: z.string().uuid(),
										})
										.strict(),
								})
								.strict(),
						})
						.strict(),
				),
			rebind: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/resources/{resourceId}/rebind",
					summary:
						"Change the connection requirement for one Workspace resource",
					description:
						"Preserves the Workspace resource ID and exact provider object while changing its personal or organization connection requirement. Uses expectedUpdatedAt to reject stale edits. Does not move or copy a credential.",
				})
				.input(
					workspaceIdInput.extend({
						resourceId: z.string().uuid(),
						expectedUpdatedAt: z.string(),
						connectionScope: z.enum(["tenant", "user"]),
						providerAccess: z
							.object({ canRead: z.literal(true), canWrite: z.boolean() })
							.strict()
							.optional(),
						connectionInstanceId: z.string().uuid().optional(),
						requiredScopes: z
							.array(z.string().trim().min(1).max(300))
							.max(50)
							.optional()
							.describe("Omit to retain the current required scopes"),
					}),
				)
				.output(z.object({ resource: OsWorkspaceResourceSchema })),
			rename: oc
				.route({
					method: "PATCH",
					path: "/workspaces/{workspaceId}/resources/{resourceId}",
					summary: "Update a Workspace resource name or slot",
					description:
						"Changes the name, slot, or both at the observed revision. Omit slot to preserve it; null clears it. Slots use lower snake_case and are unique within the Workspace, including removed references.",
				})
				.input(
					workspaceIdInput
						.extend({
							resourceId: z.string().uuid(),
							name: nameSchema.optional(),
							slot: OsWorkspaceResourceSlotSchema.nullable().optional(),
							expectedUpdatedAt: z.string(),
						})
						.refine(
							(value) => value.name !== undefined || value.slot !== undefined,
							{
								message: "Provide a name or slot to update",
							},
						),
				)
				.output(z.object({ resource: OsWorkspaceResourceSchema })),
			remove: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/resources/{resourceId}/remove",
					summary:
						"Remove a Workspace resource without revoking its connection",
					description:
						"Marks the reference removed for audit and dependency history. The underlying personal or organization connection is unchanged.",
				})
				.input(
					workspaceIdInput.extend({
						resourceId: z.string().uuid(),
						expectedUpdatedAt: z.string(),
					}),
				)
				.output(z.object({ resource: OsWorkspaceResourceSchema })),
		}),
		schedules: oc.router({
			list: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/schedules",
					summary: "List the scheduled skills that run for a Workspace",
					description:
						"A skill runs for a Workspace when the Workspace has an active resource with providerId tedix, resourceType skill and the skill id as providerResourceId; create_factory with a workspaceId adds it. Each item gives the skill's name and purpose, its daily run times, its next run and its latest finished run. Historical skipped runs are left out. Optional resource metadata: purpose (one line) and runsAt {timeZone, times[HH:MM]}, the daily local slots declared in the skill frontmatter.",
				})
				.input(workspaceIdInput.strict())
				.output(
					z.object({
						items: z.array(OsWorkspaceScheduleSchema),
					}),
				),
			allowPersonalRead: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/schedules/{resourceId}/personal-read",
					summary: "Let a scheduled skill read the owner's account, read-only",
					description:
						"For a scheduled skill whose item has personalRead, called by the Workspace owner while signed in: picks the owner's connected account for that provider, attaches it to the Workspace as a personal resource when it is not attached yet, and grants the skill's worker read access with the declared read-only tools only. The grant lasts a year unless revoked (personal_resource_delegations revoke). Returns not_connected when the owner has not connected that account.",
				})
				.input(
					workspaceIdInput
						.extend({
							resourceId: z
								.string()
								.uuid()
								.describe("The schedule's resourceId from schedules list"),
							providerId: z
								.string()
								.min(1)
								.max(200)
								.optional()
								.describe(
									"Select one declared provider for a skill that reads multiple accounts; omitted keeps the first-provider behavior",
								),
						})
						.strict(),
				)
				.output(AllowWorkspaceSchedulePersonalReadResultSchema),
			setPersonalAccess: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/resources/{resourceId}/personal-access",
					summary:
						"Choose what the Workspace's skills may do with the owner's attached account",
					description:
						"Called by the account's owner while signed in, for a personal account attached to the Workspace (a resource with connectionScope user). For every skill the Workspace links under Skills and schedules that declares tools for that account, replaces the owner's grant with one for the chosen level: none revokes it; read covers the declared reviewed read tools; organise adds the declared reviewed organising tools (Gmail: label_thread, unlabel_thread, create_label, create_draft). No level reaches a send, trash, spam or delete tool, and adding the Trash or Spam label is refused on every call. A grant lasts a year unless the level changes or it is revoked.",
				})
				.input(
					workspaceIdInput
						.extend({
							resourceId: z
								.string()
								.uuid()
								.describe("The attached personal account's resource id"),
							level: PersonalAccessLevelSchema,
						})
						.strict(),
				)
				.output(SetWorkspacePersonalAccessResultSchema),
			runNow: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/schedules/run-now",
					summary: "Run one of the Workspace's skills now",
					description:
						"Starts a run of a skill the Workspace links under Skills and schedules, outside its schedule. With no or empty params it runs exactly as its schedule would, with the schedule's params and nothing added. With params, for example a Card review Do it ({cardSheetId, row, kind, action, columns}), the server adds workspaceId and the skill's tediId. The run carries the caller's own active grants for that skill and Workspace. With needs, the run starts only when those grants reach that level; otherwise the result is needs_access and nothing runs.",
				})
				.input(RunWorkspaceSkillNowInputSchema)
				.output(RunWorkspaceSkillNowResultSchema),
			link: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/schedules/link",
					summary: "Link a skill to a Workspace, so it shows what runs it",
					description:
						"Adds the Workspace's tedix/skill resource for the skill, or restores a removed one; linking an already linked skill changes nothing. The tedi that runs it and the apps whose tools it declares are linked too (tedix/tedi, tedix/connection). The skill's schedule, tedi and runs are unchanged: the link only says this skill runs for this Workspace, so its Resources list the skill with its schedule, next run and last run.",
				})
				.input(LinkWorkspaceSkillInputSchema)
				.output(LinkWorkspaceSkillResultSchema),
			unlink: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/schedules/unlink",
					summary: "Unlink a skill from a Workspace",
					description:
						"Marks the Workspace's link to the skill removed. The skill, its schedule and its runs are unchanged, and linking it again restores the same link.",
				})
				.input(LinkWorkspaceSkillInputSchema)
				.output(UnlinkWorkspaceSkillResultSchema),
			linkFactorySkills: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/schedules/link-factory-skills",
					summary: "Link the skills a Workspace's own data says run it",
					description:
						"Finds the lane skill of every factory project bound to the Workspace (project metadata factory.workspaceId) or linked to it as a Work project, and every skill whose runs wrote revisions of the Workspace's Outputs, then links each one that is not linked yet. It also links, as their own resources, the tedi that runs each linked skill (tedix/tedi) and each app whose tools a linked skill declares (tedix/connection). Safe to repeat: an existing link is reported already_linked and kept. dryRun (the default) only reports what it would link.",
				})
				.input(LinkWorkspaceFactorySkillsInputSchema)
				.output(LinkWorkspaceFactorySkillsResultSchema),
		}),
		work: oc.router({
			listOfferProjects: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/work/offer-projects",
					summary:
						"List linked projects where the person can accept a Work offer",
				})
				.input(workspaceIdInput.strict())
				.output(OsWorkspaceWorkOfferProjectsSchema),
			listProjects: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/work/projects",
					summary: "List canonical Work projects linked to a Workspace",
					description:
						"Defines the native Work view scope without copying Work Items, dependencies, or status into the Workspace domain.",
				})
				.input(
					workspaceIdInput
						.extend({
							status: OsWorkspaceProjectStatusSchema.optional().describe(
								"Lifecycle filter; omitted returns active and removed project links",
							),
							limit: listLimitSchema,
						})
						.strict(),
				)
				.output(
					z.object({
						items: z.array(OsWorkspaceProjectSchema),
						truncated: z.boolean(),
					}),
				),
			attachProject: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/work/projects",
					summary: "Link a canonical Work project to a Workspace",
				})
				.input(workspaceIdInput.extend({ projectId: z.string().uuid() }))
				.output(z.object({ link: OsWorkspaceProjectSchema })),
			removeProject: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/work/projects/{projectId}/remove",
					summary: "Remove a Work project from a Workspace view",
				})
				.input(
					workspaceIdInput.extend({
						projectId: z.string().uuid(),
						expectedUpdatedAt: z.string(),
					}),
				)
				.output(z.object({ link: OsWorkspaceProjectSchema })),
		}),
		gadgets: oc.router({
			installOutputEditor: oc
				.route({
					method: "POST",
					summary: "Attach or explicitly upgrade a workspace output editor app",
				})
				.input(
					z.strictObject({
						workspaceId: z.string().uuid(),
						outputId: z.string().uuid(),
						kind: z.enum(["document", "sheet", "presentation"]),
						upgradeFromRevisionId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Explicitly replace the editor program only if this app revision is still current. Document content and history are preserved.",
							),
					}),
				)
				.output(z.object({ gadget: OsGadgetSchema })),
			installDocument: oc
				.route({
					method: "POST",
					summary:
						"Attach a Doc blueprint app to an existing workspace document",
				})
				.input(
					z.strictObject({
						workspaceId: z.string().uuid(),
						outputId: z.string().uuid(),
					}),
				)
				.output(z.object({ gadget: OsGadgetSchema })),
			installWorkDefaults: oc
				.route({
					method: "POST",
					summary: "Install the default Activity and Decisions apps",
				})
				.input(z.strictObject({}))
				.output(z.object({ workspaceId: z.string().uuid() })),
			workApps: oc
				.route({ method: "GET" })
				.input(z.strictObject({ limit: listLimitSchema }))
				.output(
					z.object({
						items: z.array(
							z.object({
								gadget: OsGadgetSchema,
								currentRevision: OsGadgetRevisionSchema,
							}),
						),
						truncated: z.boolean(),
					}),
				),
			search: oc
				.route({ method: "GET", summary: "Search apps in visible workspaces" })
				.input(
					z.strictObject({
						query: z
							.string()
							.trim()
							.min(1)
							.max(200)
							.refine(
								(value) => value.split(/\s+/).length <= 12,
								"Use at most 12 search terms",
							),
						limit: listLimitSchema,
					}),
				)
				.output(z.object({ items: z.array(OsWorkspaceAppSearchItemSchema) })),
			list: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/gadgets",
					summary: "List apps in a Tedix OS workspace",
				})
				.input(
					workspaceIdInput.extend({
						status: OsGadgetStatusSchema.optional().describe(
							"Filter by lifecycle status; omitted returns all statuses",
						),
						limit: listLimitSchema,
						offset: z.number().int().nonnegative().optional(),
					}),
				)
				.output(
					z.object({
						items: z.array(OsGadgetSchema),
						/** True when more rows exist beyond `limit`. */
						truncated: z.boolean(),
						nextOffset: z.number().int().nonnegative().nullable().optional(),
					}),
				),
			create: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets",
					summary: "Create a Tedix OS app",
					description:
						"Creates the app record only; the first `gadgets.revise` call records revision 1 and sets currentRevisionId.",
				})
				.input(
					workspaceIdInput.extend({
						name: nameSchema,
						description: descriptionSchema,
					}),
				)
				.output(z.object({ gadget: OsGadgetSchema })),
			get: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}",
					summary: "Get a Tedix OS app with its current revision",
				})
				.input(gadgetIdInput)
				.output(
					z.object({
						gadget: OsGadgetSchema,
						currentRevision: OsGadgetRevisionSchema.nullable().describe(
							"Null until the first revision is recorded",
						),
					}),
				),
			revise: oc
				.errors(revisionConflictErrors)
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/revisions",
					summary: "Record a new Tedix OS app revision",
					description:
						"Appends the next revision (max+1) and advances currentRevisionId in one D1 batch. With expectedRevision set, a concurrent revision write fails as the typed CONFLICT error instead of double-writing.",
				})
				.input(
					gadgetIdInput.extend({
						manifest: OsGadgetManifestWriteSchema,
						files: AppRuntimeFilesSchema.optional().describe(
							"Source files of a runtime app (entry tedix:runtime/v1); required for that entry, refused for every other",
						),
						sourceArtifactRef: z
							.string()
							.min(1)
							.max(512)
							.optional()
							.describe(
								"Reference to the built artifact this revision was recorded from; omit for manifest-only revisions",
							),
						expectedRevision: z
							.number()
							.int()
							.nonnegative()
							.optional()
							.describe(
								"Optimistic-concurrency guard: the current revision number the caller last read (0 for an app with no revisions). Omitted writes append unconditionally.",
							),
					}),
				)
				.output(
					z.object({
						gadget: OsGadgetSchema,
						revision: OsGadgetRevisionSchema,
					}),
				),
			getCode: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/code",
					summary: "Read the source files of a runtime app revision",
					description:
						"Returns the files recorded with the current revision (or the named one) of an app whose entry is tedix:runtime/v1; null when that revision carries no code.",
				})
				.input(
					gadgetIdInput.extend({
						revisionId: z
							.string()
							.uuid()
							.optional()
							.describe("A past revision; omitted reads the current one"),
						knownFilesSha256: z
							.array(AppRuntimeFilesSha256Schema)
							.max(32)
							.optional()
							.describe(
								"Hashes of files the caller already holds. When the revision's files match one, the answer carries the hash without the files.",
							),
					}),
				)
				.output(z.object({ code: AppRuntimeCodeSchema.nullable() })),
			archive: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/archive",
					summary: "Archive a Tedix OS app",
					description:
						"Archiving is refused while share links, skill read grants, open collaboration proposals or live executions still point at the app; acknowledgeDependents confirms that list.",
				})
				.input(
					gadgetIdInput.extend({
						acknowledgeDependents: AcknowledgeDependentsSchema,
					}),
				)
				.output(z.object({ gadget: OsGadgetSchema })),
			restore: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/restore",
					summary: "Restore an archived Tedix OS app",
					description:
						"Returns an archived app to active, with its current revision, state, share links and grants as they were. Restoring an active app returns it unchanged.",
				})
				.input(gadgetIdInput)
				.output(z.object({ gadget: OsGadgetSchema })),
			rename: oc
				.route({
					method: "PATCH",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}",
					summary: "Rename a Tedix OS app",
					description:
						"Updates only the app's display name; revisions, manifest, and status remain unchanged.",
				})
				.input(gadgetIdInput.extend({ name: nameSchema }))
				.output(z.object({ gadget: OsGadgetSchema })),
			run: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/executions",
					summary: "Run a Tedix OS app under policy admission",
					description:
						"Dispatches a governed execution against the app's current revision and records the receipt: actor, executing tedi, pinned revision, granted capabilities, policy decision, and runtime lineage. Requested capabilities must be a subset of the revision manifest's declared capabilities; an archived app, an app with no revision, or an undeclared capability records a denied receipt instead of executing. The manifest's governed skill (skillSlug, or entry when it is a skill slug) executes through skill-runtime after capability/policy preflight and inference-budget admission. A missing/non-executable skill, blocked preflight, or budget denial records a denied receipt with reasons. Policy-required approval, or an explicit approvalMode of required, parks the receipt awaiting_approval with a human approval request; otherwise the receipt pins the dispatched run lineage and the runtime settles it. Callers never self-report execution completion.",
				})
				.input(
					gadgetIdInput.extend({
						input: JsonValueSchema.optional().describe(
							"Execution input recorded on the receipt and passed to the dispatched skill as params; omit when the run takes none",
						),
						capabilities: z
							.array(z.string().min(1).max(200))
							.max(100)
							.optional()
							.describe(
								"Capabilities requested for this run; defaults to every capability the current revision declares",
							),
						tediId: z
							.string()
							.uuid()
							.describe(
								"The organization-owned tedi that executes this governed run",
							),
						approvalMode: z
							.enum(["policy", "required"])
							.default("policy")
							.describe(
								"policy follows the active tenant policy; required is a one-way stricter caller posture that always parks for explicit human approval and can never bypass a policy approval",
							),
						workItemId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Work Item to admit with the dispatched run; recorded on the receipt lineage",
							),
						resourceDelegationIds: z
							.array(z.string().uuid())
							.max(20)
							.default([]),
						idempotencyKey: z
							.string()
							.min(1)
							.max(128)
							.optional()
							.describe(
								"Stable caller key: repeats derive the same execution id, so a duplicate returns the already-recorded receipt instead of admitting twice. Defaults to a random key (no dedupe)",
							),
					}),
				)
				.output(
					z.object({
						execution: OsGadgetExecutionSchema.describe(
							"The runtime-owned receipt: denied when admission refused it, awaiting_approval when parked for a human decision, or queued/running/completed/failed/canceled from governed runtime evidence",
						),
					}),
				),
			delete: oc
				.route({
					method: "DELETE",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}",
					summary: "Permanently delete an archived Tedix OS app",
					description:
						"Requires os:admin, an already-archived App, and no unrevoked share links. Deletes its immutable revision rows; execution and audit evidence deliberately survive by stable id.",
				})
				.input(
					gadgetIdInput.extend({
						acknowledgeDependents: AcknowledgeDependentsSchema.describe(
							"Deleting is refused while share links, skill read grants, open collaboration proposals or live executions still point at the app; acknowledgeDependents confirms that list.",
						),
					}),
				)
				.output(z.object({ deleted: z.literal(true) })),
		}),
		conversations: oc.router({
			readAgentBrowserChat: oc
				.route({
					method: "GET",
					path: "/conversations/agent-browser-chat",
					summary:
						"Read a verified agent session's test Chat workspace or reply",
				})
				.input(AgentBrowserChatReadInputSchema)
				.output(AgentBrowserChatReadResultSchema),
			sendAgentBrowserMessage: oc
				.route({
					method: "POST",
					path: "/conversations/agent-browser-chat/messages",
					summary: "Start a test chat with one message as a verified agent",
				})
				.input(AgentBrowserChatSendInputSchema)
				.output(AgentBrowserChatTurnSchema),
			deleteAgentBrowserChat: oc
				.route({
					method: "POST",
					path: "/conversations/agent-browser-chat/delete",
					summary: "Delete the verified session's own disposable test chat",
				})
				.input(AgentBrowserChatDeleteInputSchema)
				.output(AgentBrowserChatDeleteResultSchema),
			move: oc
				.route({
					method: "POST",
					path: "/conversations/move",
					summary:
						"Move a started chat with its history and outputs to another workspace",
					description:
						"Requires write access to both workspaces. Confirm the visibility change before moving a private chat into a shared workspace.",
				})
				.input(MoveOsConversationInputSchema)
				.output(MoveOsConversationResultSchema),
			declineMove: oc
				.route({
					method: "POST",
					path: "/conversations/decline-move",
					summary: "Record that a proposed chat move was declined",
					description:
						"Saves the declined proposal as the person's placement memory so later proposals improve. Moves nothing.",
				})
				.input(DeclineOsConversationMoveInputSchema)
				.output(z.object({ recorded: z.boolean() })),
			moveTargets: oc
				.route({
					method: "GET",
					path: "/conversations/move-targets",
					summary: "List writable chat destinations",
				})
				.input(OsConversationAddressSchema.pick({ workspaceId: true }))
				.output(OsConversationMoveTargetsSchema),
			redirect: oc
				.route({
					method: "GET",
					path: "/conversations/redirect",
					summary: "Find where a workspace chat moved",
				})
				.input(OsConversationAddressSchema)
				.output(
					z.object({ destination: OsConversationAddressSchema.nullable() }),
				),
		}),
		outputs: oc.router({
			list: oc
				.route({
					method: "GET",
					path: "/outputs",
					summary: "List Tedix OS outputs",
				})
				.input(
					z.object({
						workspaceId: z
							.string()
							.uuid()
							.optional()
							.describe("Filter to outputs grouped under one workspace"),
						kind: OsOutputKindSchema.optional().describe(
							"Filter by output format; omitted returns all kinds",
						),
						status: OsOutputStatusSchema.optional().describe(
							"Filter by lifecycle status; omitted returns all statuses",
						),
						limit: listLimitSchema,
						offset: z
							.number()
							.int()
							.nonnegative()
							.default(0)
							.describe(
								"Skip this many matching outputs; use nextOffset from the previous page.",
							),
					}),
				)
				.output(
					z.object({
						items: z.array(OsOutputSchema),
						/** True when more rows exist beyond `limit`. */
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
					method: "POST",
					path: "/outputs",
					summary: "Create a Tedix OS output",
					description:
						"Creates the output with its revision-1 semantic body in one atomic write. Omit `content` to start from an empty body of the declared kind and fill it with the granular editing tools; supply it to seed the artifact in one call. The content body's kind must match the declared output kind (BAD_REQUEST otherwise); a given workspaceId must name a workspace in the caller's organization. Images: an image source may be an https link, a `tedix-asset:<sha256>` reference this file already holds, or an embedded data:image URL (PNG, JPEG, GIF, WebP or self-contained SVG). Embedded images are accepted and stored separately with the file; the saved content then names them as `tedix-asset:` references, which get_os_output_image reads.",
				})
				.input(
					z.object({
						kind: OsOutputKindSchema,
						title: nameSchema,
						workspaceId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Workspace to group the output under. Required for external coding agents (BAD_REQUEST otherwise); people may omit it.",
							),
						content: z
							.union([
								OsOutputContentInputSchema,
								z
									.string()
									.max(200_000)
									.describe(
										"Markdown document text; converted to structured blocks",
									),
							])
							.optional()
							.describe(
								"Optional initial body. Omit it to create an empty artifact of the declared kind — an empty document, sheet, or presentation — and fill it afterwards with patchDocument or patchSlides. An empty sheet has no columns, so give a sheet its columns here (or through revise) before writing cells with setSheetRange. A video must supply its body, because a video without a renderId names nothing.",
							),
						note: z
							.string()
							.max(2_000)
							.optional()
							.describe("Optional revision message for the initial body"),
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
					method: "GET",
					summary:
						"Read immutable output versions with source access checked for every version",
				})
				.input(
					z.strictObject({
						outputId: z.uuid(),
						beforeRevision: z.number().int().positive().optional(),
						revision: z.number().int().positive().optional(),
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
					method: "GET",
					path: "/outputs/{outputId}",
					summary: "Get a Tedix OS output with its current revision",
				})
				.input(outputIdInput)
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
							.describe(
								"Workspace the output was grouped under before the move",
							),
					}),
				),
			duplicate: oc
				.route({
					method: "POST",
					summary: "Duplicate a Tedix OS output",
					description:
						'Creates a new output in the same workspace from the current revision of an existing one. The copy starts at revision 1 with its own id and its own copies of the stored images; the original and its history are unchanged. The copy keeps the source-access requirements of the revision it was made from. Without a title the copy is named after the original with " copy" added.',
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
					method: "POST",
					path: "/outputs/{outputId}/revisions",
					summary: "Record a new Tedix OS output revision",
					description:
						"Replaces the output's ENTIRE body with the supplied one as the next revision (max+1) and advances currentRevisionId in one D1 batch; content left out of the new body is removed. A body equal to the current revision stores nothing: the answer has status `unchanged` and returns the current revision, so check `status` before reporting a save. To add, change or delete part of a document use patchDocument, of a presentation patchSlides, of a sheet setSheetRange. Every append captures the current revision and compare-and-swap fences that exact base, preserving its source-access requirements together with any new producer requirements; editing or redacting content does not implicitly declassify those sources. The body's kind must match the output's kind. For assistant edits to an existing workspace document, prefer collaboration.create and updatePreview so the user can review and apply changes without advancing the saved version behind a live draft. Direct revision writes do not merge with unsaved live editor changes. Supply expectedRevision with the revision this body was edited from: when newer revisions exist and they changed different cells, slides, slide elements or paragraphs, the server merges both into the next revision (note ends with 'merged with revision N') and returns it; overlapping changes, or a newer revision with stricter source-access requirements, fail as typed CONFLICT. Without expectedRevision the server still rejects a concurrent change after its own base capture with typed CONFLICT. Images: an image source may be an https link, a `tedix-asset:<sha256>` reference this file already holds, or an embedded data:image URL (PNG, JPEG, GIF, WebP or self-contained SVG). Embedded images are accepted and stored separately with the file; the saved content then names them as `tedix-asset:` references, which get_os_output_image reads.",
				})
				.input(
					outputIdInput.extend({
						content: z.union([
							OsOutputContentInputSchema,
							z
								.string()
								.max(200_000)
								.describe(
									"Markdown document text; converted to structured blocks",
								),
						]),
						note: z
							.string()
							.max(2_000)
							.optional()
							.describe("Optional revision message describing the edit"),
						expectedRevisionId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Exact current revision ID read by the caller; a mismatch returns CONFLICT",
							),
						expectedWorkspaceId: z
							.uuid()
							.optional()
							.describe(
								"Require this output to remain in the bound workspace while saving.",
							),
						expectedRevision: z
							.number()
							.int()
							.positive()
							.optional()
							.describe(
								"Additional optimistic-concurrency precondition: the current revision number the caller last read. When omitted, the server still captures and CAS-fences the base revision whose source-access requirements the new revision inherits.",
							),
					}),
				)
				.output(
					z.object({
						status: z
							.enum(["saved", "unchanged"])
							.describe(
								"`saved`: the body was stored as the revision returned. `unchanged`: the body equals the current revision, so nothing was stored (the note included) and the current revision is returned.",
							),
						output: OsOutputSchema,
						revision: OsOutputRevisionSchema,
					}),
				),
			patch: oc
				.errors(patchConflictErrors)
				.route({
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
							.describe(
								"Require this output to remain in the bound workspace while saving.",
							),
						note: z
							.string()
							.max(2_000)
							.optional()
							.describe("Optional revision message describing the edit"),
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
					method: "POST",
					path: "/outputs/{outputId}/document/patch",
					summary: "Patch a Tedix OS document output block-by-block",
					description:
						"Edits an existing document in place — append, insert, update or delete paragraphs, headings and other blocks — without resending the rest of it. Applies ordered insert/replace/delete block operations server-side against the current document revision and persists the result as the next revision through the same compare-and-swap write path as outputs.revise. The document's file preview reference carries through and its rich-text body is re-derived from the patched blocks, so formatting only the editor body can express is simplified to what the block list says. Indices are bounds-checked against the evolving block list — an out-of-range index or a non-document output fails BAD_REQUEST; a concurrent revision write fails as the typed CONFLICT error. Images: a document image source may be an https link, a `tedix-asset:<sha256>` reference this file already holds, or an embedded data:image URL (PNG, JPEG, GIF, WebP or self-contained SVG). Embedded images are accepted and stored separately with the file; the saved content then names them as `tedix-asset:` references, which get_os_output_image reads.",
				})
				.input(
					outputIdInput.extend({
						ops: z.array(OsDocumentPatchOpSchema).min(1).max(100),
						note: z
							.string()
							.max(2_000)
							.optional()
							.describe("Optional revision message describing the edit"),
						expectedRevision: z
							.number()
							.int()
							.positive()
							.optional()
							.describe(
								"Optimistic-concurrency guard: the current revision number the caller last read. Omitted patches still swap against the revision the ops were applied to.",
							),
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
					method: "POST",
					path: "/outputs/{outputId}/slides/patch",
					summary: "Patch a Tedix OS presentation output slide-by-slide",
					description:
						"Edits an existing presentation in place — add, change, reorder or remove slides (for example, turn slide 2 into a two-column layout) — without resending the rest of the deck. Applies ordered insert/replace/delete/move slide operations server-side against the current presentation revision and persists the result as the next revision through the same compare-and-swap write path as outputs.revise. Each operation carries a slide OUTLINE — title, bullets, optional notes — and the router lays out the canvas slide, so an agent describes a slide rather than positioning every element. The visual deck and its semantic projection are kept consistent: a deck is never dropped by a patch, and a presentation that has no deck yet gains one. Indices are bounds-checked against the evolving slide list — an out-of-range index or a non-presentation output fails BAD_REQUEST; a concurrent revision write fails as the typed CONFLICT error. Images: an image source may be an https link, a `tedix-asset:<sha256>` reference this file already holds, or an embedded data:image URL (PNG, JPEG, GIF, WebP or self-contained SVG). Embedded images are accepted and stored separately with the file; the saved content then names them as `tedix-asset:` references, which get_os_output_image reads.",
				})
				.input(
					outputIdInput.extend({
						ops: z.array(OsPresentationPatchOpSchema).min(1).max(100),
						note: z
							.string()
							.max(2_000)
							.optional()
							.describe("Optional revision message describing the edit"),
						expectedRevision: z
							.number()
							.int()
							.positive()
							.optional()
							.describe(
								"Optimistic-concurrency guard: the current revision number the caller last read. Omitted patches still swap against the revision the ops were applied to.",
							),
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
					method: "POST",
					path: "/outputs/{outputId}/sheet/range",
					summary: "Write a cell rectangle into a Tedix OS sheet output",
					description:
						"Edits an existing sheet in place — update cells or append rows such as a totals row — without resending the rest of it. Writes the rectangle into the current sheet revision starting at (startRow, startColumn) and persists the result as the next revision through the same compare-and-swap write path as outputs.revise. Rows are extended null-filled up to the 50,000-row cap; columns are added by editors, not by range writes, so the rectangle must fit the current column count (BAD_REQUEST otherwise, as is a non-sheet output). A concurrent revision write fails as the typed CONFLICT error.",
				})
				.input(
					outputIdInput.extend({
						startRow: z.number().int().nonnegative(),
						startColumn: z.number().int().nonnegative(),
						cells: z
							.array(
								z.array(OsSheetCellSchema).min(1).max(OS_SHEET_MAX_COLUMNS),
							)
							.min(1)
							.max(200),
						note: z
							.string()
							.max(2_000)
							.optional()
							.describe("Optional revision message describing the edit"),
						expectedRevision: z
							.number()
							.int()
							.positive()
							.optional()
							.describe(
								"Optimistic-concurrency guard: the current revision number the caller last read. Omitted writes still swap against the revision the rectangle was applied to.",
							),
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
						"An export holds only the file's own content; pass revisionHeader: true to print the title, revision number and save time above it in a pdf, png or html export of a document or sheet. pdf and png render the output's current revision through Cloudflare Browser Rendering, waiting for images and fonts. Public HTTPS PNG, JPEG, GIF and WebP images are fetched server-side with SSRF and redirect guards, a 10 MB per-image cap and a 10-second timeout, then inlined. Private networks and internal services are blocked; the public tedix.dev website is allowed. Up to six declared font families load from Google Fonts (letters, digits and spaces, at most 40 characters per family); system and generic faces use browser fonts. Unavailable weights retry without weights. Unsafe, oversized or unavailable images fail the export. xlsx, docx and pptx are written directly from the content model. PPTX embeds raster images and self-contained SVG artwork. Browser Rendering produces a PNG fallback for SVG when configured. markdown (.md) and html export documents from stored richText, falling back to semantic blocks. csv exports one selected workbook sheet as .csv when sheetId is supplied, a single-sheet output as .csv, or a workbook as a ZIP containing one CSV per sheet with cached values and column labels. Text, HTML, CSV and ZIP downloads are attachments. Bytes are stored in R2. The returned URL is API-only: download with an Authorization Bearer token for the selected organization; an OS browser login alone does not authorize it. For a browser download use the OS UI Export menu. Fails BAD_REQUEST without Browser Rendering, for an unknown sheetId, or for a format incompatible with the output kind; fails if allowed resources cannot load within the bounded render wait.",
				})
				.input(
					outputIdInput.extend({
						format: OsOutputExportFormatSchema,
						expectedWorkspaceId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Export only while the file remains in this workspace; a moved file fails with CONFLICT.",
							),
						expectedRevision: z
							.number()
							.int()
							.positive()
							.optional()
							.describe(
								"Export only this saved revision; a changed current revision fails with CONFLICT.",
							),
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
								"Print the title, revision number and save time above the content, for an internal copy. Off by default: the export holds only the file's own content. Valid only for pdf, png and html exports of documents and sheets.",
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
						url: z
							.string()
							.describe(
								"API-only download URL requiring Authorization: Bearer for the selected organization. Browser users should use the OS UI Export menu.",
							),
					}),
				),
			archive: oc
				.route({
					method: "POST",
					path: "/outputs/{outputId}/archive",
					summary: "Archive a Tedix OS output",
					description:
						"Archiving is refused while share links, open collaboration proposals, Work links or a factory schedule still point at the output; acknowledgeDependents confirms that list.",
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
					description:
						"Returns an archived output to active, with its revisions and share links as they were. Restoring an active output returns it unchanged.",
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
				.input(
					outputIdInput.extend({
						acknowledgeDependents: AcknowledgeDependentsSchema.describe(
							"Deleting is refused while share links, open collaboration proposals, Work links or a factory schedule still point at the output; acknowledgeDependents confirms that list.",
						),
					}),
				)
				.output(z.object({ deleted: z.literal(true) })),
		}),
		executions: oc.router({
			list: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/executions",
					summary: "List Tedix OS app execution receipts",
				})
				.input(
					gadgetIdInput.extend({
						status: OsGadgetExecutionStatusSchema.optional().describe(
							"Filter by receipt status; omitted returns all statuses",
						),
						callId: z
							.uuid()
							.optional()
							.describe("Return runtime traces for this app call"),
						includeTraces: z.boolean().optional(),
						limit: listLimitSchema,
					}),
				)
				.output(
					z.object({
						items: z.array(OsGadgetExecutionSchema),
						/** True when more rows exist beyond `limit`. */
						truncated: z.boolean(),
					}),
				),
			get: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/executions/{executionId}",
					summary: "Get a Tedix OS app execution receipt",
				})
				.input(executionIdInput)
				.output(z.object({ execution: OsGadgetExecutionSchema })),
			copyOutput: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/executions/{executionId}/output-copy",
					summary:
						"Copy and verify one completed direct app call output in its workspace",
					description:
						"Requires a machine agent session. By default copies and verifies the output. An explicit matching digest may publish the workspace copy for reads or clear the redundant source after publication.",
				})
				.input(
					executionIdInput.extend({
						cutover: OsGadgetExecutionOutputCutoverSchema.optional(),
					}),
				)
				.output(OsGadgetExecutionOutputCopySchema),
			archiveDetachedOutputs: oc
				.route({
					method: "POST",
					path: "/gadget-executions/archive-detached-outputs",
					summary:
						"Archive completed direct app outputs for archived private or missing workspaces",
					description:
						"Requires a machine app-admin scope and a current Work attempt. Verifies each archived copy before clearing its inline body. Returns only the verified execution IDs.",
				})
				.input(
					z.object({
						workItemId: z.uuid(),
						attemptId: z.uuid(),
						executionIds: z.array(z.uuid()).min(1).max(10),
					}),
				)
				.output(z.object({ verifiedExecutionIds: z.array(z.uuid()) })),
			export: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/executions/{executionId}/exports",
					summary: "Download a declared app execution export",
					description:
						"Resolves the descriptor from the exact app revision pinned by the completed execution, verifies the successful skill-run artifact and its declared media type, and mints a short-lived attachment URL. Source-derived executions are refused because a bearer URL cannot carry viewer-time source authorization.",
				})
				.input(
					executionIdInput.extend({
						exportId: OsGadgetExportDescriptorSchema.shape.id,
					}),
				)
				.output(
					z.object({
						descriptor: OsGadgetExportDescriptorSchema,
						fileName: z.string(),
						sizeBytes: z.number().int().nonnegative(),
						url: z.string().url(),
						urlExpiresAt: z.string(),
					}),
				),
		}),
		collaboration: oc.router({
			previewBlueprintAppUpdate: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/blueprint-update",
					summary: "Check for an update to one app from its blueprint",
				})
				.input(gadgetIdInput)
				.output(OsBlueprintAppUpdatePreviewSchema),
			createBlueprintAppUpdate: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/blueprint-update",
					summary: "Prepare a draft of an app update from its blueprint",
				})
				.input(gadgetIdInput.extend(OsBlueprintAppUpdateDraftInputSchema.shape))
				.output(OsBlueprintAppUpdateDraftResultSchema),
			list: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/collaboration-proposals",
					summary: "List agent collaboration proposals for a Canvas workspace",
					description:
						"Lists durable proposal previews independently from the live collaborative draft. Filters are tenant-scoped and a preview is never canonical artifact content.",
				})
				.input(
					workspaceIdInput.extend({
						documentType: OsCollaborationDocumentTypeSchema.optional().describe(
							"Optional document-kind filter; omitted lists both apps and outputs",
						),
						documentId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Optional document filter; omitted lists the whole workspace",
							),
						sourceKind: OsCollaborationSourceKindSchema.optional(),
						sourceId: z.string().min(1).max(200).optional(),
						statuses: z
							.array(OsCollaborationProposalStatusSchema)
							.max(4)
							.optional()
							.describe(
								"Optional lifecycle filter; omitted includes every status",
							),
						limit: listLimitSchema,
					}),
				)
				.output(
					z.object({
						items: z.array(OsCollaborationProposalSchema),
						truncated: z.boolean(),
					}),
				),
			get: oc
				.route({
					method: "GET",
					path: "/collaboration-proposals/{proposalId}",
					summary: "Get one agent collaboration proposal",
				})
				.input(proposalIdInput)
				.output(z.object({ proposal: OsCollaborationProposalSchema })),
			create: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/collaboration-proposals",
					summary: "Create an agent collaboration proposal",
					description:
						"Preferred assistant editing path for an existing workspace document. The claimed source must exactly match the authenticated workflow run or external-agent session; chat lineage is unsupported until it has an attested transport identity. Pins the proposal to the current immutable revision and records a non-canonical preview. Use updatePreview from the same producer to refine it, then let the workspace Review UI apply it after any live draft is saved.",
				})
				.input(
					workspaceIdInput.extend({
						documentType: OsCollaborationDocumentTypeSchema,
						documentId: z.string().uuid(),
						sourceKind: OsCollaborationSourceKindSchema,
						sourceId: z.string().min(1).max(512),
						content: JsonValueSchema,
					}),
				)
				.output(z.object({ proposal: OsCollaborationProposalSchema })),
			updatePreview: oc
				.route({
					method: "POST",
					path: "/collaboration-proposals/{proposalId}/preview",
					summary: "Advance an agent collaboration proposal preview",
					description:
						"Replaces the latest full preview and increments its streaming sequence under compare-and-swap. Only the server-attested producer of an open proposal can advance it; this never writes a canonical revision.",
				})
				.input(
					proposalIdInput.extend({
						expectedSequence: z.number().int().nonnegative(),
						content: JsonValueSchema,
					}),
				)
				.output(z.object({ proposal: OsCollaborationProposalSchema })),
			accept: oc
				.errors({
					CONFLICT: {
						data: z.object({ reason: z.literal("stale_base") }).optional(),
					},
				})
				.route({
					method: "POST",
					path: "/collaboration-proposals/{proposalId}/accept",
					summary: "Accept and freeze an agent collaboration proposal",
					description:
						"Freezes the preview for review with rationale and evidence. A stale app proposal is refused with reason stale_base when its changed files overlap mainline changes since its base. Disjoint file changes are rebased onto the current revision before acceptance. Acceptance alone is not canonical; merge is a separate explicit operation.",
				})
				.input(proposalDecisionInput)
				.output(z.object({ proposal: OsCollaborationProposalSchema })),
			reject: oc
				.route({
					method: "POST",
					path: "/collaboration-proposals/{proposalId}/reject",
					summary: "Reject an agent collaboration proposal",
					description:
						"Rejects an open or accepted proposal with an auditable rationale and evidence without changing canonical content.",
				})
				.input(proposalDecisionInput)
				.output(z.object({ proposal: OsCollaborationProposalSchema })),
			merge: oc
				.errors(revisionConflictErrors)
				.route({
					method: "POST",
					path: "/collaboration-proposals/{proposalId}/merge",
					summary: "Merge an accepted collaboration proposal",
					description:
						"Appends the accepted preview as the next immutable gadget/output revision and settles the proposal in one D1 batch. A changed canonical base fails with a typed revision conflict; the live collaborative draft is never overwritten. This API does not inspect unsaved editor changes: applying from the workspace Review UI is preferred because it checks draft state. A direct merge can leave an edited live draft requiring version comparison.",
				})
				.input(proposalDecisionInput)
				.output(
					z.object({
						proposal: OsCollaborationProposalSchema,
						revision: z.union([OsGadgetRevisionSchema, OsOutputRevisionSchema]),
					}),
				),
		}),
		blueprints: oc.router({
			saveWorkspace: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/save-blueprint",
					summary: "Save a workspace as a blueprint",
					description:
						"Snapshots active apps at their current committed revisions, including runtime files, manifests and unbound resource-slot requirements. Excludes app storage, outputs and chats. Creates an organization-only draft with revision 1; publishing is separate.",
				})
				.input(
					workspaceIdInput.extend({
						name: nameSchema,
						description: descriptionSchema,
					}),
				)
				.output(
					z.object({
						blueprint: OsBlueprintWithVisibilitySchema,
						revision: OsBlueprintRevisionSchema,
					}),
				),
			previewApply: oc
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/preview-apply",
					summary: "Preview a blueprint provisioning plan without writes",
				})
				.input(BlueprintApplyInputSchema)
				.output(
					z.object({
						definition: OsBlueprintDefinitionSchema,
						receipt: BlueprintApplyReceiptSchema,
						preflight: OsBlueprintPreflightSchema,
					}),
				),
			apply: oc
				.errors(preflightBlockedErrors)
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/apply",
					summary:
						"Apply a blueprint with idempotent project, Work, document and schedule provisioning",
				})
				.input(BlueprintApplyInputSchema)
				.output(
					z.object({
						receipt: BlueprintApplyReceiptSchema,
						preflight: OsBlueprintPreflightSchema,
					}),
				),
			list: oc
				.route({
					method: "GET",
					path: "/blueprints",
					summary: "List Tedix OS blueprints",
				})
				.input(
					z.object({
						status: OsBlueprintStatusSchema.optional().describe(
							"Filter by lifecycle status; omitted returns all statuses",
						),
						limit: listLimitSchema,
					}),
				)
				.output(
					z.object({
						items: z.array(OsBlueprintWithVisibilitySchema),
						/** True when more rows exist beyond `limit`. */
						truncated: z.boolean(),
					}),
				),
			create: oc
				.route({
					method: "POST",
					path: "/blueprints",
					summary: "Create a Tedix OS blueprint",
					description:
						"Creates the blueprint in draft; the first `blueprints.revise` call records revision 1 and sets currentRevisionId.",
				})
				.input(
					z.object({
						name: nameSchema,
						description: descriptionSchema,
					}),
				)
				.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
			get: oc
				.route({
					method: "GET",
					path: "/blueprints/{blueprintId}",
					summary: "Get a Tedix OS blueprint with its current revision",
				})
				.input(blueprintIdInput)
				.output(
					z.object({
						blueprint: OsBlueprintWithVisibilitySchema,
						currentRevision: OsBlueprintRevisionSchema.nullable().describe(
							"Null until the first revision is recorded",
						),
					}),
				),
			revise: oc
				.errors(revisionConflictErrors)
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/revisions",
					summary: "Record a new Tedix OS blueprint revision",
					description:
						"Appends the next revision (max+1) and advances currentRevisionId in one D1 batch. With expectedRevision set, a concurrent revision write fails as the typed CONFLICT error instead of double-writing.",
				})
				.input(
					blueprintIdInput.extend({
						definition: OsBlueprintDefinitionSchema,
						expectedRevision: z
							.number()
							.int()
							.nonnegative()
							.optional()
							.describe(
								"Optimistic-concurrency guard: the current revision number the caller last read (0 for a blueprint with no revisions). Omitted writes append unconditionally.",
							),
					}),
				)
				.output(
					z.object({
						blueprint: OsBlueprintWithVisibilitySchema,
						revision: OsBlueprintRevisionSchema,
					}),
				),
			publish: oc
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/publish",
					summary: "Publish a Tedix OS blueprint",
					description:
						"Marks the blueprint published and stamps publishedAt on its current revision. Fails BAD_REQUEST when no revision exists yet.",
				})
				.input(blueprintIdInput)
				.output(
					z.object({
						blueprint: OsBlueprintWithVisibilitySchema,
						revision: OsBlueprintRevisionSchema,
					}),
				),
			archive: oc
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/archive",
					summary: "Archive a Tedix OS blueprint",
					description:
						"Retracts the Blueprint from use and the cross-organization catalog while preserving its immutable revisions for inspection.",
				})
				.input(blueprintIdInput)
				.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
			restore: oc
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/restore",
					summary: "Restore an archived blueprint",
					description:
						"Owner/admin only. Restore the saved status and catalog visibility. Refuses old archives without saved state.",
				})
				.input(blueprintIdInput)
				.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
			delete: oc
				.route({
					method: "DELETE",
					path: "/blueprints/{blueprintId}",
					summary: "Permanently delete an archived Tedix OS blueprint",
					description:
						"Requires os:admin and an already-archived Blueprint. Deletes its revision rows; instantiated Workspaces retain denormalized provenance and preflight evidence by stable id.",
				})
				.input(blueprintIdInput)
				.output(z.object({ deleted: z.literal(true) })),
			preflight: oc
				.route({
					method: "GET",
					path: "/blueprints/{blueprintId}/preflight",
					summary: "Resolve a blueprint's pinned dependencies",
					description:
						"Read-only resolution of the blueprint's current revision's version-pinned requirements against the CALLER's organization. It never mints authority and never provisions. Each declared dependency returns one decision in the platform's shared preflight vocabulary: `allowed` (the exact pin resolved — this is the board's `available`), `missing`, `denied`, `incompatible` (the row resolved but the pinned revision/version moved, or the resolved model cannot satisfy the constraint), or `consent_required` (a user-present Descope Adaptive Connect round trip is needed). A kind with no decision was never declared. Pinned skills/policy packs resolve strictly inside the caller's organization, so a blueprint imported from another organization reports `missing`/`denied` instead of silently binding to a same-slug local row.",
				})
				.input(
					blueprintIdInput.extend({
						tediId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Tedi whose runtime profile model/runtime compatibility resolves against; without it a declared runtime requirement resolves `missing`, never assumed satisfied",
							),
						resourceBindings: z
							.array(OsBlueprintResourceBindingSchema)
							.max(25)
							.default([]),
					}),
				)
				.output(z.object({ preflight: OsBlueprintPreflightSchema })),
			instantiate: oc
				.errors(preflightBlockedErrors)
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/instantiate",
					summary: "Instantiate a Tedix OS blueprint as a workspace",
					description:
						"Runs the dependency preflight, then materializes the blueprint's current published revision as a new workspace with every declared app at revision 1 — one D1 batch, so a failure creates nothing. Provenance recorded on the workspace is the exact pinned revision id AND number plus the preflight envelope (skills and policy packs version in place, so that evidence is not reconstructible later); each app records the declaring revision id. Only a published blueprint instantiates (BAD_REQUEST otherwise); a taken workspace name fails CONFLICT with nothing created; an unresolvable definitional pin fails UNPROCESSABLE_CONTENT carrying the preflight. Unsatisfied CONNECTIONS never block: instantiation copies no credential of any kind, so they surface as `needs_consent` on the recorded preflight for the operator to connect afterwards.",
				})
				.input(
					blueprintIdInput.extend({
						workspaceName: nameSchema.describe(
							"Name for the new workspace; unique per organization",
						),
						description: descriptionSchema,
						tediId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Tedi to resolve model/runtime compatibility against; required in practice whenever the revision declares runtime requirements",
							),
						resourceBindings: z
							.array(OsBlueprintResourceBindingSchema)
							.max(25)
							.default([]),
					}),
				)
				.output(
					z.object({
						workspace: OsWorkspaceSchema,
						blueprint: OsBlueprintWithVisibilitySchema,
						/** The exact blueprint revision that was materialized. */
						revision: OsBlueprintRevisionSchema,
						/** The dependency resolution recorded on the workspace. */
						preflight: OsBlueprintPreflightSchema,
						resources: z.array(OsWorkspaceResourceSchema),
						gadgets: z.array(
							z.object({
								gadget: OsGadgetSchema,
								revision: OsGadgetRevisionSchema,
							}),
						),
					}),
				),
			export: oc
				.route({
					method: "GET",
					path: "/blueprints/{blueprintId}/export",
					summary: "Export a Tedix OS blueprint revision",
					description:
						"Projects one revision of a blueprint the caller's organization owns into the portable, versioned export envelope. The envelope is an explicit ALLOWLIST — name, description, source lifecycle status, revision metadata, the typed definition (app manifests plus version-pinned requirements), the origin identity that makes the fork nameable later, and the blueprint's own fork ancestry. It carries no credential (requirement objects are `.strict()`, so none can be represented), no storage or artifact reference, no execution receipt, no output content, no chat/memory/rationale, no instantiation evidence, no catalog visibility, and no principal id — only principal KINDS. Nothing is written: this is a read.",
				})
				.input(
					blueprintIdInput.extend({
						revisionId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Revision to export; defaults to the blueprint's current revision",
							),
					}),
				)
				.output(z.object({ export: OsBlueprintExportSchema })),
			import: oc
				.route({
					method: "POST",
					path: "/blueprints/import",
					summary: "Import a Tedix OS blueprint export envelope",
					description:
						"Validates an export envelope and, only then, persists it as a new DRAFT blueprint in the caller's organization with its revision 1 — blueprint row and revision in ONE D1 batch, so a lost name race leaves nothing behind. Validation is real: the envelope must parse (unknown top-level keys are rejected outright) and its recorded content digest must match the digest of the definition it carries, otherwise BAD_REQUEST. What is persisted is the PARSED definition re-serialized, never the submitted bytes, so nothing outside the declared schema can land in this organization's D1. The import lands as `draft` with `org` visibility regardless of what the envelope says: an import never republishes another organization's blueprint into the gallery. Fork lineage is recorded from the envelope — the exported blueprint becomes the head of the chain, ahead of any ancestry it carried — so the origin stays nameable even when the source organization is unreachable. Pinned dependencies are NOT resolved here; run blueprints.preflight afterwards to see how they resolve in this organization.",
				})
				.input(
					z.object({
						export: OsBlueprintExportSchema,
						name: nameSchema
							.optional()
							.describe(
								"Name for the imported blueprint; defaults to the envelope's name. A taken name fails CONFLICT",
							),
					}),
				)
				.output(
					z.object({
						blueprint: OsBlueprintWithVisibilitySchema,
						revision: OsBlueprintRevisionSchema,
					}),
				),
			setVisibility: oc
				.route({
					method: "POST",
					path: "/blueprints/{blueprintId}/visibility",
					summary: "Set Tedix OS blueprint catalog visibility",
					description:
						"Only a published blueprint owned by the caller's organization may change visibility (BAD_REQUEST otherwise). `catalog` lists it in the cross-organization gallery — name, description, app count, and the organization's display name become visible to every authenticated tenant; `org` retracts it.",
				})
				.input(
					blueprintIdInput.extend({
						visibility: OsBlueprintVisibilitySchema,
					}),
				)
				.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
			gallery: oc
				.route({
					method: "GET",
					path: "/blueprint-gallery",
					summary: "List the cross-organization Tedix OS blueprint gallery",
					description:
						"Catalog-visible published blueprints across every organization. The item fields are the only blueprint data that crosses the organization boundary; instantiate one with blueprints.instantiateFromGallery.",
				})
				.input(z.object({ limit: listLimitSchema }))
				.output(z.object({ items: z.array(OsBlueprintGalleryItemSchema) })),
			galleryPage: oc
				.route({
					method: "GET",
					path: "/blueprint-gallery/{blueprintId}",
					summary: "Read one gallery blueprint's landing page",
					description:
						"What one catalog-visible published blueprint does and needs: its apps, the connected accounts, resources and skills an installer must bring, the deliverables it produces, whether it is Featured, and the publisher's display name. Built from an allowlist: no organization id, creator, revision or skill ids, policy or steward pins, or app source. A private, unpublished or missing id fails NOT_FOUND identically. The same page minus the publisher's name is served signed-out at GET /public/blueprints/{blueprintId}.",
				})
				.input(blueprintIdInput)
				.output(z.object({ blueprint: OsBlueprintGalleryPageSchema })),
			galleryStarter: oc
				.route({
					method: "GET",
					path: "/blueprint-gallery/{blueprintId}/starter",
					summary: "Read one gallery blueprint as an app starter",
					description:
						"The app a catalog-visible published blueprint adds to an existing workspace: its manifest, runtime source files and the workspace sheet slots it reads, plus the gallery item fields. Only single-app templates whose outside needs are workspace sheets qualify; a template with skills, connections, policies, provisioning or a factory, or one whose app is a built-in output editor or Work view, fails UNPROCESSABLE_CONTENT and still installs through blueprints.instantiateFromGallery. A private, unpublished or missing id fails NOT_FOUND identically.",
				})
				.input(blueprintIdInput)
				.output(z.object({ starter: OsBlueprintGalleryStarterSchema })),
			setFeatured: oc
				.route({
					method: "POST",
					path: "/blueprint-gallery/{blueprintId}/featured",
					summary: "Add a gallery blueprint to the Featured set, or remove it",
					description:
						"Platform-admin curation of the gallery's Featured set. Only a catalog-visible published blueprint can be featured (NOT_FOUND otherwise, indistinguishable from a missing id). Featuring an already-featured blueprint keeps its original stamp; retracting a blueprint from the catalog hides it from the gallery whatever its Featured state.",
				})
				.input(blueprintIdInput.extend({ featured: z.boolean() }))
				.output(z.object({ item: OsBlueprintGalleryItemSchema })),
			instantiateFromGallery: oc
				.errors(preflightBlockedErrors)
				.route({
					method: "POST",
					path: "/blueprint-gallery/{blueprintId}/instantiate",
					summary:
						"Instantiate a gallery blueprint into the caller's organization",
					description:
						"Copies the gallery blueprint's current published revision into the caller's organization as a new published blueprint — recording gallery provenance in its description — then instantiates that copy as a workspace exactly like blueprints.instantiate. The copy and the workspace are written in ONE D1 batch, so a taken workspace name fails CONFLICT with nothing created, not even an orphan blueprint. The source resolves only while it is catalog-visible and published (NOT_FOUND otherwise, indistinguishable from a missing id). Preflight runs against the CALLER's organization: pinned skill ids and org-scoped policy packs from the publishing organization are not reachable here and fail UNPROCESSABLE_CONTENT rather than binding to a same-slug local row.",
				})
				.input(
					blueprintIdInput.extend({
						workspaceName: nameSchema.describe(
							"Name for the new workspace; unique per organization",
						),
						tediId: z
							.string()
							.uuid()
							.optional()
							.describe(
								"Tedi to resolve model/runtime compatibility against; without it a declared runtime requirement resolves `missing`",
							),
						resourceBindings: z
							.array(OsBlueprintResourceBindingSchema)
							.max(25)
							.default([]),
					}),
				)
				.output(
					z.object({
						workspace: OsWorkspaceSchema,
						/** The new published blueprint copied into the caller's organization. */
						blueprint: OsBlueprintWithVisibilitySchema,
						/** The copied revision (revision 1 of the new blueprint). */
						revision: OsBlueprintRevisionSchema,
						/** The dependency resolution recorded on the workspace. */
						preflight: OsBlueprintPreflightSchema,
						resources: z.array(OsWorkspaceResourceSchema),
						gadgets: z.array(
							z.object({
								gadget: OsGadgetSchema,
								revision: OsGadgetRevisionSchema,
							}),
						),
					}),
				),
		}),
		inspections: oc.router({
			workspaces: oc
				.route({
					method: "GET",
					path: "/inspections/workspaces",
					summary: "List the workspaces an organization admin can inspect",
					description:
						"Every active workspace of the organization, private ones included, for its active owners and admins. Lists names only; reading one needs a recorded inspection.",
				})
				.input(z.object({}).strict())
				.output(z.object({ items: z.array(OsInspectableWorkspaceSchema) })),
			start: oc
				.route({
					method: "POST",
					path: "/inspections",
					summary: "Start a read-only inspection of a workspace",
					description:
						"An active owner or admin records an inspection of a workspace, with an optional reason. For the next hour they can read its files, app list, chat history and activity, and change nothing. The record is shown to the workspace's members and in the organization audit log.",
				})
				.input(OsWorkspaceInspectionStartInputSchema)
				.output(OsWorkspaceInspectionStartSchema),
			history: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/inspections",
					summary: "List the inspections of a workspace",
					description:
						"Who among the organization's admins inspected this workspace, and when, newest first.",
				})
				.input(z.object({ workspaceId: z.string().uuid() }).strict())
				.output(
					z.object({ items: z.array(OsWorkspaceInspectionRecordSchema) }),
				),
		}),
	});

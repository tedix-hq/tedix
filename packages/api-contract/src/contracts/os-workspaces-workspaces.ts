import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { WorkspaceFileUndoInputSchema } from "../schemas/workspace-file-action";
import {
	OsWorkspaceChangeRecordsInputSchema,
	OsWorkspaceMemoryExportInputSchema,
	OsWorkspaceChangeRecordsExportSchema,
} from "../schemas/os-workspace-change-records";
import {
	MemoryExportBundleSchema,
	WorkspaceBriefSchema,
	WorkspaceMemoryDecisionSchema,
	WorkspaceMemoryModeSchema,
} from "../schemas/memory-revision";
import {
	MemoryPolicyReadInputSchema,
	MemoryPolicyRollbackInputSchema,
	MemoryPolicySaveInputSchema,
	MemoryPolicySaveResultSchema,
	MemoryPolicyViewSchema,
} from "../schemas/memory-policy";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { AcknowledgeDependentsSchema } from "../schemas/common";
import { ApprovalModeSchema } from "../schemas/workspace-agent-access";
import {
	WorkspaceActivityItemSchema,
	WorkspaceChangeKindSchema,
} from "../schemas/workspace-feed";
import { OsBlueprintStewardTediIdSchema } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import {
	OsBlueprintUpgradeReportSchema,
	OsWorkspaceBlueprintDecisionSchema,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsBlueprintInstalledAssetsSchema } from "@tedix/api-contract/schemas/os-blueprints";
import {
	WorkspaceConversationChargesInputSchema,
	WorkspaceConversationChargesSchema,
	OsArchivedPurgeInputSchema,
	OsArchivedPurgeResultSchema,
	OsWorkspaceSchema,
	OsWorkspacePreferenceSchema,
	OsWorkspaceStatusSchema,
	WorkspaceRecoveryDrillInputSchema,
	WorkspaceRecoveryDrillResultSchema,
	OsWorkspaceVisibilitySchema,
	OS_WORKSPACE_ICON_CONTENT_TYPES,
	OS_WORKSPACE_ICON_MAX_BYTES,
} from "../schemas/os-workspaces";
import {
	listLimitSchema,
	workspaceIdInput,
	nameSchema,
	preflightBlockedErrors,
	descriptionSchema,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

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

export const workspacesContract = oc.router({
	rehearseStorageRecovery: oc
		.route({
			method: "POST",
			path: "/workspaces/storage-recovery-drill",
			summary:
				"Rehearse workspace SQLite, document, execution receipt, and app state mutation recovery in a disposable EU fixture",
			description:
				"Machine-agent only. Use one drill ID for prepare, restore and verify. Prepare copies the document and sheet bodies to a separate backup prefix; restore deletes the live bodies, copies them back from that backup and returns `restarting` while the disposable object restarts. Verify then reads the restored bodies without rewriting them, and only its result determines whether recovery succeeded. No existing workspace can be targeted.",
		})
		.route({
			mcp: {
				tool: "rehearse_workspace_storage_recovery",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(WorkspaceRecoveryDrillInputSchema)
		.output(WorkspaceRecoveryDrillResultSchema),
	conversationCharges: oc
		.route({
			mcp: {
				tool: "get_workspace_conversation_charges",
				renameFrom: "workspaces_conversation_charges",
				endpointScope: "mcp:settings.read",
			},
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
		.route({
			mcp: {
				tool: "list_os_workspace_change_records",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(OsWorkspaceChangeRecordsInputSchema)
		.output(OsWorkspaceChangeRecordsExportSchema),
	exportMemory: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/memory-export",
			summary: "Export a workspace's memory as a portable bundle",
			description:
				"Return every retained memory revision of the workspace, one JSON revision per line with each key's history oldest first. Each revision carries the content hash of its value. Requires workspace admin access.",
		})
		.route({
			mcp: {
				tool: "export_os_workspace_memory",
				kind: "read",
				scope: "mcp:apps.admin",
			},
		})
		.input(OsWorkspaceMemoryExportInputSchema)
		.output(MemoryExportBundleSchema),
	readBrief: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/brief",
			summary: "Read approved workspace context and pending decisions",
			mcp: { hidden: true },
		})
		.input(workspaceIdInput.strict())
		.output(WorkspaceBriefSchema),
	setMemoryMode: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/memory-mode",
			summary: "Set how a private workspace learns",
			mcp: { hidden: true },
		})
		.input(
			workspaceIdInput.extend({ mode: WorkspaceMemoryModeSchema }).strict(),
		)
		.output(z.object({ mode: WorkspaceMemoryModeSchema })),
	readMemoryPolicy: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/brief/memory-policy",
			summary: "Read a workspace's effective memory policy and its layers",
			mcp: { hidden: true },
		})
		.input(MemoryPolicyReadInputSchema)
		.output(MemoryPolicyViewSchema),
	saveMemoryPolicy: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/memory-policy",
			summary: "Save one layer of the memory policy as a new revision",
			mcp: { hidden: true },
		})
		.input(MemoryPolicySaveInputSchema)
		.output(MemoryPolicySaveResultSchema),
	rollbackMemoryPolicy: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/memory-policy/rollback",
			summary: "Restore an earlier revision of one memory policy layer",
			mcp: { hidden: true },
		})
		.input(MemoryPolicyRollbackInputSchema)
		.output(MemoryPolicySaveResultSchema),
	reviewBriefMemory: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/brief/review",
			summary: "Approve or reject a workspace brief or lesson revision",
			mcp: { hidden: true },
		})
		.input(WorkspaceMemoryDecisionSchema)
		.output(z.object({ reviewed: z.boolean() })),
	undoFileAction: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/file-actions/{approvalId}/undo",
			summary: "Undo a workspace chat file action",
			// Chat Undo requires a signed-in person with workspace build access.
			mcp: { hidden: true },
		})
		.input(WorkspaceFileUndoInputSchema)
		.output(z.object({ undone: z.literal(true) })),
	list: oc
		.route({
			mcp: {
				tool: "list_os_workspaces",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			path: "/workspaces",
			summary: "List workspaces",
		})
		.input(
			z.strictObject({
				status: OsWorkspaceStatusSchema.optional().describe(
					"Omit for all statuses",
				),
				search: z
					.string()
					.trim()
					.max(200)
					.optional()
					.describe(
						"Case-insensitive name or description substring, before pagination",
					),
				limit: listLimitSchema,
				offset: z.coerce.number().int().min(0).default(0),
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
		.route({
			mcp: {
				tool: "list_os_workspace_activity",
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
			summary: "Create a workspace",
		})
		.route({
			mcp: {
				tool: "create_os_workspace",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "get_or_create_personal_workspace",
				renameFrom: "workspaces_personal",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "choose_personal_workspace",
				renameFrom: "workspaces_choose_personal",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "create_workspace_from_conversation",
				renameFrom: "workspaces_create_from_conversation",
				scope: "mcp:apps.write",
			},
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
			mcp: {
				tool: "get_os_workspace",
				kind: "read",
				endpointScope: "mcp:apps.read",
			},
			method: "GET",
			path: "/workspaces/{workspaceId}",
			summary: "Get a workspace and its URL",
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
			description: "Change workspace name, description or visibility.",
		})
		.route({
			mcp: {
				tool: "update_os_workspace",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(workspaceUpdateSchema)
		.output(z.object({ workspace: OsWorkspaceSchema })),
	setIcon: oc
		.route({
			method: "PUT",
			path: "/workspaces/{workspaceId}/icon",
			summary: "Set a Tedix OS workspace icon",
			description:
				"Set a workspace icon. Use base64 PNG, JPEG, WebP or safe SVG (1 MB max). Requires edit access.",
		})
		.route({
			mcp: {
				tool: "set_os_workspace_icon",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
					.describe("The image bytes, base64-encoded (at most 1 MB decoded)"),
			}),
		)
		.output(z.object({ workspace: OsWorkspaceSchema })),
	removeIcon: oc
		.route({
			method: "DELETE",
			path: "/workspaces/{workspaceId}/icon",
			summary: "Remove a Tedix OS workspace icon",
			description:
				"Reset the workspace icon to initials. Requires edit access.",
		})
		.route({
			mcp: {
				tool: "remove_os_workspace_icon",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "set_os_workspace_default_tedi",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "set_os_workspace_agent_access",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
					.describe("The loosest mode members may pick; null for the default"),
			}),
		)
		.output(z.object({ workspace: OsWorkspaceSchema })),
	archive: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/archive",
			summary: "Archive a Tedix OS workspace",
			description:
				"Archive a workspace. Use acknowledgeDependents to confirm reported references.",
		})
		.route({
			mcp: {
				tool: "archive_os_workspace",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
			description: "Reactivate a workspace and keep its existing contents.",
		})
		.route({
			mcp: {
				tool: "restore_os_workspace",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "delete_os_workspace",
				kind: "destructive",
				scope: "mcp:apps.admin",
			},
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
		.route({
			mcp: {
				tool: "purge_archived_os_items",
				kind: "destructive",
				scope: "mcp:apps.admin",
			},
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
		.route({
			mcp: {
				tool: "preview_archived_os_cleanup",
				kind: "read",
				scope: "mcp:apps.admin",
			},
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
		.route({
			mcp: {
				tool: "preview_os_blueprint_upgrade",
				kind: "read",
				scope: "mcp:apps.read",
			},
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
					stewardTediId: OsBlueprintStewardTediIdSchema.describe(
						"A tedi to steward the workspace from now on; defaults to the tedi chosen when it was instantiated, else the steward the blueprint names by slug",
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
				"Records the operator's explicit decision about a named candidate revision, backed by the same report previewBlueprintUpgrade returns (it is re-resolved here, so the recorded evidence is never stale). `stay_pinned` changes no pin and no app — it writes the decision, which is what separates a reviewed workspace from an unreviewed one. `apply` re-pins the workspace and reconciles its apps in ONE D1 batch: apps the candidate adds are created at revision 1, apps whose manifest changed get an appended revision, apps the candidate drops are archived, and the workspace keeps the revision it left as its rollback reference together with the preflight envelope recorded there. Before that batch an apply installs what the candidate carries as source, exactly as blueprints.instantiate does, keeping the steward chosen at instantiation unless stewardTediId names another: a missing steward tedi is created from the steward template and each missing skill asset is recorded as a DRAFT owned by the steward; these survive a later failed batch, are reused on retry, and `installed` names them. Creating them needs the caller's tedi-create and skill-write authority. Every write in the batch is fenced on the pin the decision was computed against, so a concurrent apply fails CONFLICT with nothing half-written. An apply whose candidate has an unresolvable definitional pin fails UNPROCESSABLE_CONTENT carrying the preflight; an apply the report marks not allowed (for example a changed factory contract) fails UNPROCESSABLE_CONTENT; staying pinned is always allowed, since a blocked candidate is exactly when an operator chooses to stay.",
		})
		.route({
			mcp: {
				tool: "decide_os_blueprint_upgrade",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
				stewardTediId: OsBlueprintStewardTediIdSchema.describe(
					"A tedi to steward the workspace from now on; defaults to the tedi chosen when it was instantiated, else the steward the blueprint names by slug",
				),
			}),
		)
		.output(
			z.object({
				workspace: OsWorkspaceSchema,
				/** The report the decision was recorded against. */
				report: OsBlueprintUpgradeReportSchema,
				decision: OsWorkspaceBlueprintDecisionSchema,
				/** The steward tedi and draft skills an apply installed from the candidate's source; null for stay_pinned. */
				installed: OsBlueprintInstalledAssetsSchema.nullable(),
			}),
		),
});

export const workspacePreferencesContract = oc.router({
	list: oc
		.route({
			method: "GET",
			path: "/workspace-preferences",
			summary: "List personal Tedix OS workspace preferences",
			description:
				"Returns presentation-only favorite and recency metadata for the current user. Workspace ownership and lifecycle remain authoritative in os_workspaces.",
		})
		.route({
			mcp: {
				tool: "list_os_workspace_preferences",
				renameFrom: "workspace_preferences_list",
				scope: "mcp:apps.read",
			},
		})
		.input(z.strictObject({}))
		.output(z.object({ items: z.array(OsWorkspacePreferenceSchema) })),
	setFavorite: oc
		.route({
			method: "PUT",
			path: "/workspaces/{workspaceId}/favorite",
			summary: "Set a personal workspace favorite",
		})
		.route({
			mcp: {
				tool: "set_os_workspace_favorite",
				renameFrom: "workspace_preferences_set_favorite",
				scope: "mcp:apps.write",
			},
		})
		.input(workspaceIdInput.extend({ favorite: z.boolean() }))
		.output(z.object({ preference: OsWorkspacePreferenceSchema })),
	touch: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/touch",
			summary: "Record a personal workspace visit",
		})
		.route({
			mcp: {
				tool: "touch_os_workspace",
				renameFrom: "workspace_preferences_touch",
				scope: "mcp:apps.write",
			},
		})
		.input(workspaceIdInput)
		.output(z.object({ preference: OsWorkspacePreferenceSchema })),
});

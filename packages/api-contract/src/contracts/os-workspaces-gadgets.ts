import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	AcknowledgeDependentsSchema,
	JsonValueSchema,
} from "../schemas/common";
import { AddWorkspaceAppTemplateInputSchema } from "../schemas/workspace-chat-action";
import {
	AppRuntimeCodeSchema,
	AppRuntimeFilesSha256Schema,
	AppRuntimeFilesSchema,
	AppRuntimeMethodSchema,
} from "../schemas/os-app-runtime";
import {
	OsGadgetExecutionSchema,
	OsGadgetExecutionStatusSchema,
	OsGadgetExecutionOutputCopySchema,
	OsGadgetExecutionOutputCutoverSchema,
	OsGadgetExportDescriptorSchema,
	OsGadgetManifestWriteSchema,
	OsGadgetRevisionSchema,
	OsGadgetSchema,
	OsSidebarPageSchema,
	OsGadgetStatusSchema,
	OsWorkspaceAppSearchItemSchema,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	revisionConflictErrors,
	listLimitSchema,
	workspaceIdInput,
	gadgetIdInput,
	nameSchema,
	descriptionSchema,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

const executionIdInput = gadgetIdInput.extend({
	executionId: z.string().uuid(),
});

export const gadgetsContract = oc.router({
	addTemplate: oc
		.route({ method: "POST", summary: "Add a template app to a workspace" })
		.route({
			mcp: {
				tool: "add_workspace_app_template",
				kind: "write",
				endpointScope: true,
				scope: "mcp:apps.write",
			},
		})
		.input(AddWorkspaceAppTemplateInputSchema)
		.output(
			z.object({
				gadget: OsGadgetSchema,
				revision: OsGadgetRevisionSchema,
				openSlots: z.array(z.object({ slot: z.string(), label: z.string() })),
			}),
		),
	installOutputEditor: oc
		.route({
			method: "POST",
			summary: "Attach or explicitly upgrade a workspace output editor app",
		})
		.route({
			mcp: {
				tool: "install_workspace_output_editor",
				renameFrom: "gadgets_install_output_editor",
				scope: "mcp:apps.write",
			},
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
			summary: "Attach a Doc blueprint app to an existing workspace document",
		})
		.route({
			mcp: {
				hidden: true,
				retired: true,
				tool: "install_workspace_document_app",
				renameFrom: "gadgets_install_document",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "install_work_defaults",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(z.strictObject({}))
		.output(z.object({ workspaceId: z.string().uuid() })),
	workApps: oc
		.route({ method: "GET" })
		.route({
			description: "List workspace apps available for Work.",
			mcp: { tool: "list_work_apps", kind: "read", scope: "mcp:apps.read" },
		})
		.input(
			z.strictObject({
				limit: listLimitSchema,
				organizationOnly: z
					.boolean()
					.optional()
					.describe("Only apps in workspaces shared with the organization."),
				entry: z
					.string()
					.trim()
					.min(1)
					.max(200)
					.optional()
					.describe(
						"Only installed apps with this entry, including the runtime versions of Activity and Decisions, oldest first.",
					),
				sidebar: OsSidebarPageSchema.optional().describe(
					"Only apps placed on this sidebar page, oldest first",
				),
				projectDashboardsInWorkspace: z
					.uuid()
					.optional()
					.describe("Only project dashboard copies in this workspace."),
			}),
		)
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
		.route({
			method: "GET",
			summary:
				"Search apps in visible workspaces, or list the most recently changed ones",
		})
		.route({
			mcp: {
				tool: "search_workspace_apps",
				renameFrom: "gadgets_search",
				scope: "mcp:apps.read",
			},
		})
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
					)
					.optional()
					.describe("Omit to list apps by their last change, newest first"),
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
		.route({
			mcp: { tool: "list_os_gadgets", kind: "read", scope: "mcp:apps.read" },
		})
		.input(
			z.strictObject({
				...workspaceIdInput.shape,
				status: OsGadgetStatusSchema.optional().describe(
					"Filter by lifecycle status; omitted returns all statuses",
				),
				excludeOutputEditors: z
					.boolean()
					.optional()
					.describe(
						"Omit the dedicated editor apps installed for individual files.",
					),
				limit: listLimitSchema,
				offset: z.coerce.number().int().nonnegative().optional(),
			}),
		)
		.output(
			z.object({
				items: z.array(OsGadgetSchema),
				defaultAppId: z
					.string()
					.uuid()
					.nullable()
					.optional()
					.describe(
						"Active app this workspace opens on when nothing else is selected; null when no app claims it",
					),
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
		.route({
			mcp: { tool: "create_os_gadget", kind: "write", scope: "mcp:apps.write" },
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
		.route({
			mcp: { tool: "get_os_gadget", kind: "read", scope: "mcp:apps.read" },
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
		.route({
			mcp: { tool: "revise_os_gadget", kind: "write", scope: "mcp:apps.write" },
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
				note: z
					.string()
					.trim()
					.min(1)
					.max(2000)
					.optional()
					.describe(
						"One plain sentence saying what this version changes for people, shown in the app's Version history",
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
		.route({
			mcp: {
				tool: "get_os_gadget_code",
				renameFrom: "gadgets_get_code",
				scope: "mcp:apps.read",
			},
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
		.output(
			z.object({
				code: AppRuntimeCodeSchema.nullable(),
				manifest: OsGadgetRevisionSchema.shape.manifest.optional(),
			}),
		),
	archive: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/archive",
			summary: "Archive a Tedix OS app",
			description:
				"Archiving is refused while share links, skill read grants, open collaboration proposals or live executions still point at the app; acknowledgeDependents confirms that list.",
		})
		.route({
			mcp: {
				tool: "archive_os_gadget",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "restore_os_gadget",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: { tool: "rename_os_gadget", kind: "write", scope: "mcp:apps.write" },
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
		.route({
			mcp: {
				tool: "run_os_gadget",
				kind: "destructive",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: ["apps:write"],
			},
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
				resourceDelegationIds: z.array(z.string().uuid()).max(20).default([]),
				idempotencyKey: z
					.string()
					.min(1)
					.max(128)
					.optional()
					.describe(
						"Stable caller key: an identical request returns the recorded receipt. Reuse with changed input, tedi, Work Item, capabilities, or resource delegations returns CONFLICT in the same approval mode. Omit to start a new execution.",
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
		.route({
			mcp: {
				tool: "delete_os_gadget",
				kind: "destructive",
				scope: "mcp:apps.admin",
			},
		})
		.input(
			gadgetIdInput.extend({
				acknowledgeDependents: AcknowledgeDependentsSchema.describe(
					"Deleting is refused while share links, skill read grants, open collaboration proposals or live executions still point at the app; acknowledgeDependents confirms that list.",
				),
			}),
		)
		.output(z.object({ deleted: z.literal(true) })),
});

export const executionsContract = oc.router({
	list: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/executions",
			summary: "List Tedix OS app execution receipts",
		})
		.route({
			mcp: {
				tool: "list_os_gadget_executions",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(
			z.strictObject({
				...gadgetIdInput.shape,
				status: OsGadgetExecutionStatusSchema.optional().describe(
					"Filter by receipt status; omitted returns all statuses",
				),
				callId: z
					.uuid()
					.optional()
					.describe("Return runtime traces for this app call"),
				includeTraces: z.boolean().optional(),
				methods: z
					.array(AppRuntimeMethodSchema)
					.min(1)
					.max(50)
					.optional()
					.describe(
						"Return only calls of these app functions, such as the ones an app declares as changes. A page can hold fewer than `limit` rows; use nextOffset for older ones",
					),
				limit: listLimitSchema,
				offset: z.coerce
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Skip this many executions. Use nextOffset from the previous page.",
					),
			}),
		)
		.output(
			z.object({
				items: z.array(OsGadgetExecutionSchema),
				/** True when more rows exist beyond `limit`. */
				truncated: z.boolean(),
				nextOffset: z.number().int().nonnegative().nullable(),
			}),
		),
	get: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/executions/{executionId}",
			summary: "Get a Tedix OS app execution receipt",
		})
		.route({
			mcp: {
				tool: "get_os_gadget_execution",
				kind: "read",
				scope: "mcp:apps.read",
			},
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
		.route({
			mcp: {
				tool: "copy_os_gadget_execution_output",
				kind: "write",
				scope: "mcp:apps.write",
			},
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
		.route({
			mcp: {
				tool: "archive_detached_os_gadget_execution_outputs",
				kind: "write",
				scope: "mcp:apps.admin",
				endpointScope: true,
				approvedMachineScopes: ["mcp:apps.admin"],
			},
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
		.route({
			mcp: {
				hidden: true,
				retired: true,
				tool: "export_workspace_app_execution",
				renameFrom: "executions_export",
				scope: "mcp:apps.write",
			},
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
});

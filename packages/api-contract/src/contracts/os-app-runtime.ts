import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { z } from "zod";
import { baseErrors } from "../errors";
import { JsonValueSchema } from "../schemas/common";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetRevisionSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsGadgetResourceGrantSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { OsCollaborationProposalSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	AppRuntimeScopeSchema,
	AppRuntimeTriggerStateSchema,
	AppRuntimePublicOperationsSchema,
	AppRuntimeMethodSchema,
	AppRuntimeArgumentsSchema,
	AppRuntimeSessionResultSchema,
	AppRuntimeOperationSchema,
	AppClientErrorSchema,
	APP_CLIENT_ERRORS_PER_REPORT,
	AppDraftRoomScopeSchema,
	AppDraftRoomSubmissionSchema,
	AppDraftRoomSnapshotSchema,
	AppDraftRoomSubmitResultSchema,
	AppServerStorageKeySchema,
	AppServerStorageListInputSchema,
	AppServerStorageListResultSchema,
} from "../schemas/os-app-runtime";

export const osAppRuntimeContract = oc
	.route({ tags: ["os-app-runtime"], prefix: "/os-app-runtime" })
	.errors(baseErrors)
	.router({
		listTriggers: oc
			.route({
				method: "POST",
				path: "/triggers",
				summary: "List an app's automatic runs and switches",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(AppRuntimeScopeSchema.strict())
			.output(z.object({ items: z.array(AppRuntimeTriggerStateSchema) })),
		setTriggerEnabled: oc
			.route({
				method: "POST",
				path: "/set-trigger-enabled",
				summary: "Switch one automatic run on or off",
				mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					triggerId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
					enabled: z.boolean(),
				}).strict(),
			)
			.output(z.object({ enabled: z.boolean() })),
		client: oc
			.route({
				method: "POST",
				path: "/client",
				summary: "Read the opened app's browser client",
				mcp: {
					tool: "read_app_browser_client",
					renameFrom: "client_os_app_runtime",
					scope: "mcp:apps.read",
				},
			})
			.input(AppRuntimeScopeSchema.strict())
			.output(
				AppRuntimeSessionResultSchema.extend({
					client: z.string(),
					files: z.record(z.string(), z.string()).optional(),
					revision: z.number().int().positive(),
					settings: z.record(z.string(), JsonValueSchema),
					grants: z.array(OsGadgetResourceGrantSchema),
					capabilities: z.array(z.string()).optional(),
				}),
			),
		readOutput: oc
			.route({
				method: "POST",
				path: "/read-output",
				summary: "Read an Output through an opened app slot",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					session: z.string().min(1).max(16000),
					slot: z.string().min(1).max(160),
				}).strict(),
			)
			.output(OsOutputContentSchema),
		reportClientErrors: oc
			.route({
				method: "POST",
				path: "/report-client-errors",
				summary: "Save errors the app's page threw in the browser",
				description:
					"Needs the use role at least and an opened app session. Each distinct error (kind and line) becomes one capped Runs receipt per revision with a count; no viewer data is stored. Rate limited.",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					session: z.string().min(1).max(16000),
					errors: z
						.array(AppClientErrorSchema)
						.min(1)
						.max(APP_CLIENT_ERRORS_PER_REPORT),
				}).strict(),
			)
			.output(z.object({ saved: z.number().int().nonnegative() })),
		clientErrorStatus: oc
			.route({
				method: "POST",
				path: "/client-error-status",
				summary: "Whether the app's current revision has browser errors",
				mcp: {
					hidden: true,
					retired: true,
					tool: "get_app_client_error_status",
					scope: "mcp:apps.read",
				},
			})
			.input(AppRuntimeScopeSchema.strict())
			.output(
				z.object({
					revision: z.number().int().nullable(),
					failingSinceRevision: z.number().int().nullable(),
				}),
			),
		open: oc
			.route({
				method: "POST",
				path: "/open",
				summary: "Open the deployed workspace app",
				mcp: { tool: "open_os_app", kind: "read", scope: "mcp:apps.read" },
			})
			.input(AppRuntimeScopeSchema.strict())
			.output(AppRuntimeSessionResultSchema),
		listOperations: oc
			.route({
				method: "POST",
				path: "/operations",
				summary:
					"Discover a runtime app's operations, input schemas, effects and Output slots without reading code",
				mcp: {
					tool: "list_os_app_operations",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(AppRuntimeScopeSchema.strict())
			.output(
				z.object({
					revisionId: z.uuid(),
					operations: AppRuntimePublicOperationsSchema,
				}),
			),
		invokeOperation: oc
			.route({
				method: "POST",
				path: "/invoke-operation",
				summary:
					"Call a declared app operation with named input; open the app first for a scoped session",
				description:
					"Input is checked against the manifest JSON Schema and passed as the method's sole argument. Effects are author declarations; existing app grants and caller access still apply.",
				mcp: {
					tool: "invoke_os_app_operation",
					kind: "destructive",
					scope: "mcp:apps.write",
				},
			})
			.input(
				AppRuntimeScopeSchema.extend({
					session: z.string().min(1).max(16000),
					name: AppRuntimeMethodSchema,
					input: z.record(z.string(), JsonValueSchema),
				}).strict(),
			)
			.output(z.object({ result: JsonValueSchema })),
		call: oc
			.route({
				method: "POST",
				path: "/call",
				summary: "Call a workspace app with a scoped session",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					session: z.string().min(1).max(16000),
					method: AppRuntimeMethodSchema,
					args: AppRuntimeArgumentsSchema.default([]),
				}).strict(),
			)
			.output(z.object({ result: JsonValueSchema })),
		listStorage: oc
			.route({
				method: "POST",
				path: "/storage/list",
				summary: "List what an app's server.js saved, as its owner or builder",
				description:
					"A signed-in person with the build role (or the workspace owner) lists the key-value records the published app keeps with ctx.storage.kv, in key order. The app host reads the storage itself and never runs the app's code for it.",
				mcp: {
					hidden: true,
					retired: true,
					tool: "list_os_app_storage",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(AppServerStorageListInputSchema.strict())
			.output(AppServerStorageListResultSchema),
		deleteStorage: oc
			.route({
				method: "POST",
				path: "/storage/delete",
				summary: "Delete one record from an app's server.js storage",
				description:
					"A signed-in person with the build role (or the workspace owner) deletes one key from the published app's ctx.storage.kv. The app host deletes it without running the app's code, and the audit trail names the person.",
				mcp: {
					tool: "delete_os_app_storage",
					kind: "destructive",
					scope: "mcp:apps.admin",
				},
			})
			.input(
				AppRuntimeScopeSchema.extend({
					key: AppServerStorageKeySchema,
				}).strict(),
			)
			.output(z.object({ deleted: z.boolean() })),
		draft: oc
			.route({
				method: "POST",
				path: "/draft",
				summary: "Open a proposal in an isolated app facet",
				mcp: { tool: "preview_os_app_draft", scope: "mcp:apps.write" },
			})
			.input(AppRuntimeScopeSchema.extend({ proposalId: z.uuid() }).strict())
			.output(AppRuntimeSessionResultSchema),
		readDraftRoom: oc
			.route({
				method: "POST",
				path: "/read-draft-room",
				summary:
					"Read the shared draft code and OT position without publishing it",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(AppDraftRoomScopeSchema)
			.output(AppDraftRoomSnapshotSchema),
		submitDraftChange: oc
			.route({
				method: "POST",
				path: "/submit-draft-change",
				summary:
					"Submit an attributed change to the same shared draft stream people edit",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(
				AppDraftRoomScopeSchema.extend({
					submission: AppDraftRoomSubmissionSchema,
				}).strict(),
			)
			.output(
				z.strictObject({
					result: AppDraftRoomSubmitResultSchema,
					snapshot: AppDraftRoomSnapshotSchema,
				}),
			),
		saveDraft: oc
			.route({
				method: "POST",
				path: "/save-draft",
				summary: "Save Code edits or resolved app draft files for review",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					expectedRevisionId: z.uuid(),
					content: OsAppDraftContentSchema,
					proposalId: z.uuid().optional(),
					expectedSequence: z.number().int().nonnegative().optional(),
				}).strict(),
			)
			.output(z.object({ proposal: OsCollaborationProposalSchema })),
		mergeDraft: oc
			.route({
				method: "POST",
				path: "/merge-draft",
				summary: "Compare a draft with its base and the latest app revision",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					proposalId: z.uuid(),
					expectedSequence: z.number().int().nonnegative(),
				}).strict(),
			)
			.output(
				z.object({
					revisionId: z.uuid(),
					manifest: z.string(),
					files: z.record(z.string(), z.string()),
					conflicts: z.array(z.string()),
				}),
			),
		proposeEdit: oc
			.route({
				method: "POST",
				path: "/propose-edit",
				summary:
					"Read current app files and propose exact replacements from workspace Home",
				mcp: { tool: "propose_os_app_edit", scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					conversationId: z.string().min(1).max(200).optional(),
					expectedRevisionId: z.uuid(),
					proposalId: z.uuid().optional(),
					expectedSequence: z.number().int().nonnegative().optional(),
					edits: z
						.array(
							z
								.object({
									path: z
										.string()
										.min(1)
										.describe("App file to change, such as client.js"),
									before: z
										.string()
										.min(1)
										.describe(
											"Exact current text; must occur once in the file",
										),
									after: z.string().describe("Replacement text"),
								})
								.strict(),
						)
						.min(1)
						.max(24)
						.describe("Exact text replacements, applied in order"),
					summary: z
						.string()
						.trim()
						.min(1)
						.max(2000)
						.optional()
						.describe(
							"One plain sentence saying what people will see differently in the app; it becomes the version's note when the change is published",
						),
				}).strict(),
			)
			.output(
				z.object({
					proposal: OsCollaborationProposalSchema,
					previewUrl: z.string(),
				}),
			),
		acceptEdit: oc
			.route({
				method: "POST",
				path: "/accept-edit",
				summary: "Accept and publish an app draft at its reviewed sequence",
				mcp: { tool: "accept_os_app_edit", scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					proposalId: z.uuid(),
					expectedSequence: z.number().int().nonnegative(),
					rationale: z.string().min(1).max(4000),
				}).strict(),
			)
			.output(z.object({ revision: OsGadgetRevisionSchema })),
		revisions: oc
			.route({
				method: "POST",
				path: "/revisions",
				summary: "List earlier app revisions for restore",
				mcp: { tool: "list_os_app_revisions", scope: "mcp:apps.read" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					limit: z.number().int().min(1).max(100).default(20),
				}).strict(),
			)
			.output(
				z.object({
					revisions: z.array(
						OsGadgetRevisionSchema.extend({
							note: z
								.string()
								.nullable()
								.describe(
									"What this version changed, as said when it was published; null when nothing was said",
								),
							author: z
								.strictObject({ name: z.string(), self: z.boolean() })
								.optional()
								.describe(
									"The signed-in person who saved this version and whether they are the caller. Absent for versions an agent or an automation saved.",
								),
						}),
					),
				}),
			),
		restoreRevision: oc
			.route({
				method: "POST",
				path: "/restore-revision",
				summary:
					"Restore an earlier app revision as a new version, preserving history",
				mcp: { tool: "restore_os_app_revision", scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					revisionId: z.uuid(),
					expectedRevisionId: z.uuid(),
				}).strict(),
			)
			.output(z.object({ revision: OsGadgetRevisionSchema })),
		preview: oc
			.route({
				method: "POST",
				path: "/preview",
				summary: "Open an isolated preview of an app revision",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					revisionId: z.uuid(),
					previewId: z.uuid(),
				}).strict(),
			)
			.output(AppRuntimeSessionResultSchema),
		triggerWebhook: oc
			.route({
				method: "POST",
				path: "/trigger-webhook",
				summary:
					"Get the address and signing secret of an app's webhook trigger",
				description:
					"Builders only. The sender signs `<timestamp>.<raw body>` with the secret (HMAC-SHA256, hex) and sends X-Tedix-Timestamp (Unix seconds) and X-Tedix-Signature: sha256=<hex>. Renaming the trigger rotates the secret.",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					triggerId: z.string().min(1).max(40),
				}).strict(),
			)
			.output(z.object({ url: z.string().url(), secret: z.string() })),
		capability: oc
			.route({
				method: "POST",
				path: "/capability",

				summary: "Invoke a signed app resource capability",
				mcp: {
					tool: "invoke_app_resource_capability",
					renameFrom: "capability_os_app_runtime",
					audience: "platform",
				},
			})
			.input(
				z
					.object({
						session: z.string().max(16000),
						/** The call's access check, so a read need not repeat it. */
						callGrant: z.string().max(4000).optional(),
						operation: AppRuntimeOperationSchema,
						slot: z.string().min(1).max(160),
						args: JsonValueSchema,
					})
					.strict(),
			)
			.output(JsonValueSchema),
		recordTail: oc
			.route({
				method: "POST",
				path: "/tail",

				summary: "Record an app trace in the gadget execution ledger",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(
				AppRuntimeScopeSchema.extend({
					organizationId: z.string().min(1),
					tailId: z.uuid(),
					callId: z.uuid().optional(),
					revisionId: z.uuid(),
					events: z.array(JsonValueSchema).max(10),
				}).strict(),
			)
			.output(z.object({ recorded: z.boolean() })),
	});

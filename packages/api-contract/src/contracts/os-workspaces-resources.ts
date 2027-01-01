import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import {
	AvailableWorkspaceConnectionSchema,
	LinkWorkspaceConnectionsInputSchema,
	LinkWorkspaceConnectionsResultSchema,
	ReviewWorkspaceStandingAccessInputSchema,
	ReviewWorkspaceStandingAccessResultSchema,
} from "../schemas/workspace-available-connections";
import { OsOutputFolderPathSchema } from "../schemas/os-output-folder";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	OwnPlanMissSchema,
	WorkspaceFileMetadataSchema,
	WorkspaceChatFileInputSchema,
	WorkspaceChatFileLocationSchema,
	WorkspaceFileReferenceSchema,
	WorkspaceFilePartSchema,
	WorkspaceFileSourceSchema,
	WorkspacePhotoMetadataSchema,
} from "../schemas/workspace-files";
import {
	OsWorkspacePdfReadSchema,
	OsWorkspaceDriveFileInputSchema,
	OsWorkspaceDriveListInputSchema,
	OsWorkspaceDriveListResultSchema,
	OsWorkspaceDriveReadSchema,
	OsWorkspaceResourceSchema,
	OsWorkspaceResourceSelectionSchema,
	OsWorkspaceResourceSlotSchema,
	OsWorkspaceResourceStatusSchema,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	listLimitSchema,
	workspaceIdInput,
	nameSchema,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

const appPhotoScope = z.object({
	workspaceId: z.uuid(),
	gadgetId: z.uuid(),
	session: z.string().min(1).max(16000),
});
const fileUploadTicket = z.object({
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
});

export const resourcesContract = oc.router({
	reviewStandingAccess: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/resources/{resourceId}/standing-access",
			summary:
				"Review and confirm selected actions on a linked organization account",
			mcp: { hidden: true, scope: "mcp:settings.admin" },
		})
		.input(ReviewWorkspaceStandingAccessInputSchema)
		.output(ReviewWorkspaceStandingAccessResultSchema),
	revokeStandingAccess: oc
		.route({
			method: "DELETE",
			path: "/workspaces/{workspaceId}/standing-access/{grantId}",
			summary: "Withdraw a workspace connection permission",
			mcp: { hidden: true, scope: "mcp:settings.admin" },
		})
		.input(z.strictObject({ workspaceId: z.uuid(), grantId: z.uuid() }))
		.output(z.strictObject({ withdrawn: z.literal(true) })),
	availableConnections: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/resources/available-connections",
			summary: "List the signed-in person's connection choices",
		})
		.route({
			mcp: {
				tool: "list_workspace_connection_choices",
				renameFrom: "resources_available_connections",
				scope: "mcp:apps.read",
			},
		})
		.input(workspaceIdInput)
		.output(z.array(AvailableWorkspaceConnectionSchema)),
	linkConnections: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/resources/link-connections",
			summary: "Add selected connected accounts to a workspace",
		})
		.route({
			mcp: {
				tool: "link_workspace_connections",
				renameFrom: "resources_link_connections",
				scope: "mcp:apps.write",
			},
		})
		.input(LinkWorkspaceConnectionsInputSchema)
		.output(LinkWorkspaceConnectionsResultSchema),
	requestFileUpload: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/files/upload",
			summary: "Request a workspace file upload",
			description:
				"Request signed upload URLs (15 min) for up to 200 MiB. Each successful PUT returns a JSON receipt with partNumber and etag. Pass those receipts in order to confirmFileUpload or confirmChatFileUpload for chatOnly. To add a version of an existing upload, pass its Output ID as versionOfOutputId.",
		})
		.route({
			mcp: {
				tool: "request_os_workspace_file_upload",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			WorkspaceFileMetadataSchema.extend({
				workspaceId: z.uuid(),
				chatOnly: z.literal(true).optional(),
				versionOfOutputId: z
					.uuid()
					.optional()
					.describe(
						"Append to this uploaded file in the workspace, keeping its title, folder, comments and links. Omit to create a separate file. Incompatible with chatOnly.",
					),
				source: WorkspaceFileSourceSchema.optional(),
			}),
		)
		.output(fileUploadTicket),
	requestAppPhotoUpload: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/app-photos/upload",
			summary: "Request an image upload for an opened workspace app",
			mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
		})
		.input(appPhotoScope.extend(WorkspacePhotoMetadataSchema.shape).strict())
		.output(fileUploadTicket),
	confirmAppPhotoUpload: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/app-photos/confirm",
			summary: "Save a photo uploaded for an opened workspace app",
			mcp: { hidden: true, retired: true, scope: "mcp:apps.write" },
		})
		.input(
			appPhotoScope
				.extend({
					resourceId: z.uuid(),
					parts: z.array(WorkspaceFilePartSchema).min(1).max(3),
				})
				.strict(),
		)
		.output(z.object({ outputId: z.uuid() })),
	confirmFileUpload: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/files/confirm",
			summary: "Confirm a workspace file upload",
			description:
				"Confirm with the resourceId from requestFileUpload and the ordered partNumber and etag receipts from the successful PUT responses. If requested with versionOfOutputId, append a version and return the original file and Output. Otherwise set document to also create a previewable Output. Safe to retry with the same resourceId and receipts.",
		})
		.route({
			mcp: {
				tool: "confirm_os_workspace_file_upload",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			WorkspaceFileReferenceSchema.extend({
				parts: z.array(WorkspaceFilePartSchema).min(1).max(25),
				document: z
					.boolean()
					.optional()
					.describe("Also publish a document preview in Files"),
				folderPath: OsOutputFolderPathSchema.optional().describe(
					"With document, the folder in Files to put it in, such as Contracts/2027",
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
		.route({
			mcp: {
				tool: "confirm_os_workspace_chat_file_upload",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			WorkspaceFileReferenceSchema.extend({
				parts: z.array(WorkspaceFilePartSchema).min(1).max(25),
			}),
		)
		.output(
			WorkspaceFileMetadataSchema.extend({
				resourceId: z.uuid(),
				ownPlanMisses: OwnPlanMissSchema.optional().describe(
					"What Claude Code or Codex on a person's own computer cannot read of this file: all of it, all but the start (rest), or a scanned PDF (scan, Codex only)",
				),
			}),
		),
	checkFileForOwnPlan: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/chat-files/own-plan",
			summary:
				"Check what Claude Code or Codex on a person's own computer misses of a workspace file",
		})
		.route({ mcp: { hidden: true } })
		.input(workspaceIdInput.extend({ outputId: z.string().min(1).max(200) }))
		.output(z.object({ ownPlanMisses: OwnPlanMissSchema.nullable() })),
	saveChatFile: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/chat-files/save",
			summary: "Save a chat attachment to workspace Files",
		})
		.route({
			mcp: {
				tool: "save_os_workspace_chat_file",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			WorkspaceChatFileInputSchema.extend({
				versionOfOutputId: z
					.uuid()
					.optional()
					.describe(
						"Append the attached file to this uploaded Output instead of creating a separate file.",
					),
			}),
		)
		.output(z.object({ outputId: z.uuid() })),
	getFile: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/files/{resourceId}",
			summary: "Get an authenticated workspace file preview",
			description:
				"Get a 5-minute preview URL. Requests still require the caller's credential and workspace access.",
		})
		.route({
			mcp: {
				tool: "get_os_workspace_file",
				kind: "read",
				scope: "mcp:apps.read",
			},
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
				source: WorkspaceFileSourceSchema.optional(),
			}),
		),
	list: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/resources",
			summary: "List external resources selected for a Workspace",
			description:
				"Show the files and linked resources in a workspace, without credentials.",
		})
		.route({
			mcp: {
				tool: "list_os_workspace_resources",
				endpointScope: true,
				scope: "mcp:apps.read",
			},
		})
		.input(
			z.strictObject({
				...workspaceIdInput.shape,
				status: OsWorkspaceResourceStatusSchema.optional().describe(
					"Omit for active and removed resources",
				),
				slots: z.array(OsWorkspaceResourceSlotSchema).min(1).max(50).optional(),
				limit: listLimitSchema,
				offset: z.coerce
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe("Use nextOffset from the previous page"),
			}),
		)
		.output(
			z.object({
				items: z.array(OsWorkspaceResourceSchema),
				truncated: z.boolean(),
				nextOffset: z.number().int().nonnegative().nullable(),
			}),
		),
	create: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/resources",
			summary: "Add a concrete external resource to a Workspace",
			description: "Attach a provider reference using an existing connection.",
		})
		.route({
			mcp: {
				tool: "create_os_workspace_resource",
				endpointScope: true,
				scope: "mcp:apps.write",
			},
		})
		.input(
			workspaceIdInput.extend({
				selection: OsWorkspaceResourceSelectionSchema,
				requireAvailableConnection: z.boolean().optional(),
				slot: OsWorkspaceResourceSlotSchema.optional().describe(
					"Omit to leave the workspace slot unassigned",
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
				"List direct children of an attached Drive folder with access rechecked.",
		})
		.route({
			mcp: {
				tool: "list_os_workspace_drive_files",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(OsWorkspaceDriveListInputSchema.extend(workspaceIdInput.shape))
		.output(OsWorkspaceDriveListResultSchema),
	readDriveFile: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/resources/{resourceId}/drive-file",
			summary: "Read a byte range of a connected Drive file",
			description:
				"Read up to 8192 bytes (base64) from an attached Drive file or direct child. Native files are exported. Send expectedVersion on later ranges.",
		})
		.route({
			mcp: {
				tool: "read_os_workspace_drive_file",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(OsWorkspaceDriveFileInputSchema.extend(workspaceIdInput.shape))
		.output(z.object({ read: OsWorkspaceDriveReadSchema })),
	readPdf: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/resources/{resourceId}/pdf",
			summary: "Read pages from an exact Workspace-bound PDF",
			description:
				"Read bounded, page-numbered PDF text and a content hash through the authorized connection.",
		})
		.route({
			mcp: {
				tool: "read_os_workspace_pdf",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(
			workspaceIdInput.extend({
				resourceId: z.string().uuid(),
				pageStart: z.coerce.number().int().min(1).max(1000).default(1),
				pageLimit: z.coerce.number().int().min(1).max(2).default(1),
				charOffset: z.coerce.number().int().min(0).max(200000).default(0),
			}),
		)
		.output(z.object({ pdf: OsWorkspacePdfReadSchema })),
	get: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/resources/{resourceId}",
			summary: "Get a workspace resource",
		})
		.route({
			mcp: {
				tool: "get_os_workspace_resource",
				endpointScope: true,
				scope: "mcp:apps.read",
			},
		})
		.input(workspaceIdInput.extend({ resourceId: z.string().uuid() }))
		.output(z.object({ resource: OsWorkspaceResourceSchema })),
	startRepositoryWork: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/resources/{resourceId}/repository-work",
			summary: "Start repository work and open its chat",
			description:
				"Creates or reuses one accepted Work Item linked to an active Workspace project, starts the chosen tedi on it and opens a chat in the Workspace that shows the run. A repeat with the same idempotencyKey starts nothing twice. Repository credentials stay in the connection and GitHub App.",
		})
		.route({
			mcp: {
				hidden: true,
				retired: true,
				tool: "start_workspace_repository_work",
				renameFrom: "resources_start_repository_work",
				scope: "mcp:apps.write",
			},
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
					runId: z.string(),
					status: z
						.string()
						.describe(
							"queued, completed, failed, or requires_approval when a person must approve the start first.",
						),
					conversationId: z
						.string()
						.nullable()
						.describe(
							"The chat the run reports in, as /chat opens it. Null when it could not be opened; the Work Item still shows the run.",
						),
				})
				.strict(),
		),
	rebind: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/resources/{resourceId}/rebind",
			summary: "Change the connection requirement for one Workspace resource",
			description:
				"Preserves the Workspace resource ID and exact provider object while changing its personal or organization connection requirement. Uses expectedUpdatedAt to reject stale edits. Does not move or copy a credential.",
		})
		.route({
			mcp: {
				hidden: true,
				retired: true,
				tool: "rebind_workspace_connection",
				renameFrom: "resources_rebind",
				scope: "mcp:apps.write",
			},
		})
		.input(
			workspaceIdInput.extend({
				resourceId: z.string().uuid(),
				expectedUpdatedAt: z.string(),
				connectionScope: z.enum(["tenant", "user"]),
				requireAvailableConnection: z.boolean().optional(),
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
		.route({
			mcp: { tool: "rename_os_workspace_resource", scope: "mcp:apps.write" },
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
			summary: "Remove a Workspace resource without revoking its connection",
			description:
				"Remove a resource reference without revoking its connection.",
		})
		.route({
			mcp: { tool: "remove_os_workspace_resource", scope: "mcp:apps.admin" },
		})
		.input(
			workspaceIdInput.extend({
				resourceId: z.string().uuid(),
				expectedUpdatedAt: z.string(),
			}),
		)
		.output(z.object({ resource: OsWorkspaceResourceSchema })),
});

import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	LocalFolderActionSchema,
	LocalFolderResultSchema,
	LocalTaskInputSchema,
	LocalTaskReadInputSchema,
	LocalTaskResultSchema,
} from "../schemas/local-folder";
import {
	WorkspaceFileUndoInputSchema,
	WorkspaceUndoneChangesInputSchema,
} from "../schemas/workspace-file-action";
import { ApprovalModeSchema } from "../schemas/workspace-agent-access";
import {
	WorkspaceActivityItemSchema,
	WorkspaceChangeKindSchema,
} from "../schemas/workspace-feed";
import { OsWorkspaceSchema } from "../schemas/os-workspaces";
import {
	descriptionSchema,
	listLimitSchema,
	nameSchema,
	workspaceIdInput,
} from "../schemas/os-workspace-procedure-schemas";
import {
	WorkspaceCreateInputSchema,
	WorkspaceListInputSchema,
	WorkspaceSetIconInputSchema,
	WorkspaceUpdateInputSchema,
} from "../schemas/os-workspace-management";
import { workspaceBlueprintUpgradeContract } from "./os-workspaces-blueprint-upgrade";
import { workspaceLifecycleContract } from "./os-workspaces-lifecycle";
import { workspaceMemoryContract } from "./os-workspaces-memory";
import { workspaceOpenItemContract } from "./os-workspaces-open-item";
import { workspaceOperationsContract } from "./os-workspaces-operations";

export const workspacesContract = oc.router({
	...workspaceOperationsContract,
	...workspaceMemoryContract,
	...workspaceOpenItemContract,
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
	recordUndoneChanges: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/undone-changes",
			summary: "Keep that changes of a chat reply were undone",
			// The chat's Undo records its own result.
			mcp: { hidden: true },
		})
		.input(WorkspaceUndoneChangesInputSchema)
		.output(z.object({ recorded: z.boolean() })),
	localFolder: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/local-folder",
			summary: "Read which folder a workspace on this computer uses",
			// Only a screen of Tedix on this Mac needs it.
			mcp: { hidden: true },
		})
		.input(workspaceIdInput)
		.output(LocalFolderResultSchema),
	useLocalFolder: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/local-folder",
			summary: "Open a file of that folder, or undo a chat's change to it",
			// The person sees the result on their own computer.
			mcp: { hidden: true },
		})
		.input(LocalFolderActionSchema)
		.output(z.object({ done: z.literal(true) })),
	localTask: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/local-task",
			summary: "Read how the chat of a task on this computer is going",
			// The task page shows an agent the same progress and result.
			mcp: { hidden: true },
		})
		.input(LocalTaskReadInputSchema)
		.output(LocalTaskResultSchema),
	runLocalTask: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/local-task",
			summary: "Start or stop the chat of a task on this computer",
			// The Mac app runs the task; an agent gives it one with create_work_item.
			mcp: { hidden: true },
		})
		.input(LocalTaskInputSchema)
		.output(z.object({ done: z.literal(true) })),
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
		.input(WorkspaceListInputSchema)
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
		.input(WorkspaceCreateInputSchema)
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
				hidden: true,
				retired: true,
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
		.input(WorkspaceUpdateInputSchema)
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
		.input(WorkspaceSetIconInputSchema)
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
				hidden: true,
				retired: true,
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
	...workspaceLifecycleContract,
	...workspaceBlueprintUpgradeContract,
});

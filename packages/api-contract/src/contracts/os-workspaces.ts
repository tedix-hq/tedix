import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import {
	AgentBrowserChatDeleteInputSchema,
	AgentBrowserChatDeleteResultSchema,
	AgentBrowserChatReadInputSchema,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "../schemas/agent-browser-chat";
import {
	WorkspaceChatTurnReadInputSchema,
	WorkspaceChatTurnSchema,
} from "../schemas/workspace-chat-turn";
import { oc } from "@orpc/contract";
import {
	ChatImportConfirmInputSchema,
	ChatImportLinkInputSchema,
	ChatImportTranscriptSchema,
} from "../schemas/chat-import";
import * as z from "zod";
import { baseErrors } from "../errors";
import { JsonValueSchema } from "../schemas/common";
import {
	OsInspectableWorkspaceSchema,
	OsWorkspaceInspectionRecordSchema,
	OsWorkspaceInspectionStartInputSchema,
	OsWorkspaceInspectionStartSchema,
} from "../schemas/os-workspace-inspections";
import {
	OsBlueprintAppUpdatePreviewSchema,
	OsBlueprintAppUpdateDraftInputSchema,
	OsBlueprintAppUpdateDraftResultSchema,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetRevisionSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	OsCollaborationDocumentTypeSchema,
	OsCollaborationProposalSchema,
	OsCollaborationProposalStatusSchema,
	OsCollaborationSourceKindSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputRevisionSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	OsWorkspaceProjectSchema,
	OsWorkspaceProjectStatusSchema,
	OsWorkspaceWorkOfferProjectsSchema,
	OsConversationAddressSchema,
	DeclineOsConversationMoveInputSchema,
	MoveOsConversationInputSchema,
	MoveOsConversationResultSchema,
	OsConversationMoveTargetsSchema,
} from "../schemas/os-workspaces";
import {
	AllowWorkspaceSchedulePersonalReadResultSchema,
	CancelOsChatScheduleInputSchema,
	CancelOsTediScheduleInputSchema,
	CreateOsTediScheduleInputSchema,
	OsTediScheduleResultSchema,
	UpdateOsTediScheduleInputSchema,
	LinkWorkspaceFactorySkillsInputSchema,
	LinkWorkspaceFactorySkillsResultSchema,
	LinkWorkspaceSkillInputSchema,
	LinkWorkspaceSkillResultSchema,
	OsScheduleListInputSchema,
	OsScheduleListResultSchema,
	OsWorkspaceScheduleSchema,
	PersonalAccessLevelSchema,
	RunWorkspaceSkillNowInputSchema,
	RunWorkspaceSkillNowResultSchema,
	SetWorkspacePersonalAccessResultSchema,
	UnlinkWorkspaceSkillResultSchema,
} from "../schemas/os-workspace-schedules";
import {
	revisionConflictErrors,
	listLimitSchema,
	workspaceIdInput,
	gadgetIdInput,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";
import { workspacesContract } from "@tedix/api-contract/contracts/os-workspaces-workspaces";
import { workspacePreferencesContract } from "@tedix/api-contract/contracts/os-workspaces-preferences";
import { resourcesContract } from "@tedix/api-contract/contracts/os-workspaces-resources";
import {
	gadgetsContract,
	executionsContract,
} from "@tedix/api-contract/contracts/os-workspaces-gadgets";
import { outputsContract } from "@tedix/api-contract/contracts/os-workspaces-outputs";
import { blueprintsContract } from "@tedix/api-contract/contracts/os-workspaces-blueprints";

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

export const osWorkspacesContract = oc
	.route({ tags: ["os-workspaces"], prefix: "/os-workspaces" })
	.errors(baseErrors)
	.router({
		workspaces: workspacesContract,
		workspacePreferences: workspacePreferencesContract,
		resources: resourcesContract,
		schedules: oc.router({
			listAll: oc
				.route({
					method: "GET",
					path: "/schedules",
					summary: "List schedules you can access",
					mcp: { tool: "list_os_schedules", scope: "mcp:apps.read" },
				})
				.input(OsScheduleListInputSchema)
				.output(OsScheduleListResultSchema),
			cancelTedi: oc
				.route({
					method: "DELETE",
					path: "/schedules/tedis/{tediId}/{id}",
					summary: "Cancel a scheduled tedi reminder or task",
					mcp: {
						tool: "cancel_tedi_schedule",
						renameFrom: "schedules_cancel_tedi",
						scope: "mcp:apps.admin",
					},
				})
				.input(CancelOsTediScheduleInputSchema)
				.output(z.strictObject({ removed: z.boolean() })),
			createTedi: oc
				.route({
					method: "POST",
					path: "/schedules/tedis/{tediId}",
					summary: "Create a recurring schedule for a tedi",
					description:
						"Creates a recurring schedule (kind cron or every) that wakes the tedi with a message in a session, the same way the tedi's own cron tool would, with the same limits: at least one minute apart, no seconds field, and a cap on jobs per tedi. A schedule with the same name is replaced. Recurring schedules stop after 30 days unless expiresAt says otherwise (at most 365 days). Needs permission to update tedis.",
					mcp: {
						tool: "create_tedi_schedule",
						renameFrom: "schedules_create_tedi",
						scope: "mcp:apps.admin",
					},
				})
				.input(CreateOsTediScheduleInputSchema)
				.output(OsTediScheduleResultSchema),
			updateTedi: oc
				.route({
					method: "PATCH",
					path: "/schedules/tedis/{tediId}/{id}",
					summary: "Edit a tedi's recurring schedule",
					description:
						"Changes the name, timing, message, session or expiry of one schedule shown by list_schedules, with the same limits as schedules_create_tedi. Fields you leave out stay as they are. Policy-managed and chat reminder schedules cannot be edited. Needs permission to update tedis.",
					mcp: {
						tool: "update_tedi_schedule",
						renameFrom: "schedules_update_tedi",
						scope: "mcp:apps.admin",
					},
				})
				.input(UpdateOsTediScheduleInputSchema)
				.output(OsTediScheduleResultSchema),
			cancelChat: oc
				.route({
					method: "DELETE",
					path: "/schedules/workspaces/{workspaceId}/{id}",
					summary: "Cancel your scheduled workspace reminder or task",
					mcp: {
						tool: "cancel_workspace_chat_schedule",
						renameFrom: "schedules_cancel_chat",
						scope: "mcp:apps.admin",
					},
				})
				.input(CancelOsChatScheduleInputSchema)
				.output(z.strictObject({ removed: z.boolean() })),
			list: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/schedules",
					summary: "List the scheduled skills that run for a Workspace",
					description:
						"A skill runs for a Workspace when the Workspace has an active resource with providerId tedix, resourceType skill and the skill id as providerResourceId; create_factory with a workspaceId adds it. Each item gives the skill's name and purpose, its daily run times, its next run and its latest finished run. Historical skipped runs are left out. Optional resource metadata: purpose (one line) and runsAt {timeZone, times[HH:MM]}, the daily local slots declared in the skill frontmatter.",
					mcp: { tool: "list_os_workspace_schedules", scope: "mcp:apps.read" },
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
					mcp: {
						tool: "grant_schedule_personal_read",
						renameFrom: "schedules_allow_personal_read",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "set_schedule_personal_access",
						renameFrom: "schedules_set_personal_access",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "run_workspace_skill_now",
						renameFrom: "schedules_run_now",
						scope: "mcp:apps.write",
					},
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
					mcp: { tool: "link_os_workspace_skill", scope: "mcp:apps.write" },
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
					mcp: { tool: "unlink_os_workspace_skill", scope: "mcp:apps.admin" },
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
					mcp: {
						tool: "link_os_workspace_factory_skills",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "list_workspace_work_offer_projects",
						renameFrom: "work_list_offer_projects",
						scope: "mcp:apps.read",
					},
				})
				.input(
					workspaceIdInput.extend({ forRun: z.boolean().optional() }).strict(),
				)
				.output(OsWorkspaceWorkOfferProjectsSchema),
			listProjects: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/work/projects",
					summary: "List canonical Work projects linked to a Workspace",
					description:
						"Defines the native Work view scope without copying Work Items, dependencies, or status into the Workspace domain.",
					mcp: {
						tool: "list_workspace_work_projects",
						renameFrom: "work_list_projects",
						scope: "mcp:apps.read",
					},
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
					mcp: {
						tool: "attach_workspace_work_project",
						renameFrom: "work_attach_project",
						endpointScope: true,
						scope: "mcp:apps.write",
					},
				})
				.input(workspaceIdInput.extend({ projectId: z.string().uuid() }))
				.output(z.object({ link: OsWorkspaceProjectSchema })),
			removeProject: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/work/projects/{projectId}/remove",
					summary: "Remove a Work project from a Workspace view",
					mcp: {
						tool: "remove_workspace_work_project",
						renameFrom: "work_remove_project",
						scope: "mcp:apps.admin",
					},
				})
				.input(
					workspaceIdInput.extend({
						projectId: z.string().uuid(),
						expectedUpdatedAt: z.string(),
					}),
				)
				.output(z.object({ link: OsWorkspaceProjectSchema })),
		}),
		gadgets: gadgetsContract,
		conversations: oc.router({
			previewImportLink: oc
				.input(ChatImportLinkInputSchema)
				.output(ChatImportTranscriptSchema),
			confirmImport: oc
				.route({ method: "POST" })
				.input(ChatImportConfirmInputSchema)
				.output(OsConversationAddressSchema),
			readChatTurn: oc
				.route({
					method: "GET",
					path: "/conversations/turn",
					summary:
						"Read one chat turn's status, model and reply by its id, read-only",
					mcp: {
						tool: "read_workspace_chat_turn",
						nameScopes: { read_workspace_chat_turn: "mcp:messaging" },
						renameFrom: "conversations_read_chat_turn",
						scope: "mcp:apps.read",
					},
				})
				.input(WorkspaceChatTurnReadInputSchema)
				.output(WorkspaceChatTurnSchema),
			readAgentBrowserChat: oc
				.route({
					method: "GET",
					path: "/conversations/agent-browser-chat",
					summary:
						"Read a verified agent session's test Chat workspace or reply",
					mcp: {
						tool: "read_verified_agent_test_chat",
						nameScopes: { read_verified_agent_test_chat: "mcp:messaging" },
						renameFrom: "conversations_read_agent_browser_chat",
						scope: "mcp:apps.read",
					},
				})
				.input(AgentBrowserChatReadInputSchema)
				.output(AgentBrowserChatReadResultSchema),
			sendAgentBrowserMessage: oc
				.route({
					method: "POST",
					path: "/conversations/agent-browser-chat/messages",
					summary: "Start a test chat with one message as a verified agent",
					mcp: {
						tool: "send_verified_agent_test_message",
						nameScopes: { send_verified_agent_test_message: "mcp:messaging" },
						renameFrom: "conversations_send_agent_browser_message",
						scope: "mcp:apps.write",
					},
				})
				.input(AgentBrowserChatSendInputSchema)
				.output(AgentBrowserChatTurnSchema),
			deleteAgentBrowserChat: oc
				.route({
					method: "POST",
					path: "/conversations/agent-browser-chat/delete",
					summary: "Delete the verified session's own disposable test chat",
					mcp: {
						tool: "delete_verified_agent_test_chat",
						nameScopes: { delete_verified_agent_test_chat: "mcp:messaging" },
						renameFrom: "conversations_delete_agent_browser_chat",
						toolScope: "mcp:apps.write",
						scopeTool: "delete_agent_browser_chat",
						scope: "mcp:apps.write",
					},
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
					mcp: { tool: "move_os_conversation", scope: "mcp:apps.write" },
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
					mcp: {
						tool: "decline_chat_move",
						nameScopes: { decline_chat_move: "mcp:messaging" },
						renameFrom: "conversations_decline_move",
						scope: "mcp:apps.write",
					},
				})
				.input(DeclineOsConversationMoveInputSchema)
				.output(z.object({ recorded: z.boolean() })),
			moveTargets: oc
				.route({
					method: "GET",
					path: "/conversations/move-targets",
					summary: "List writable chat destinations",
					mcp: {
						tool: "list_chat_move_targets",
						nameScopes: { list_chat_move_targets: "mcp:messaging" },
						renameFrom: "conversations_move_targets",
						scope: "mcp:apps.read",
					},
				})
				.input(OsConversationAddressSchema.pick({ workspaceId: true }))
				.output(OsConversationMoveTargetsSchema),
			redirect: oc
				.route({
					method: "GET",
					path: "/conversations/redirect",
					summary: "Find where a workspace chat moved",
					mcp: {
						tool: "get_workspace_chat_redirect",
						nameScopes: { get_workspace_chat_redirect: "mcp:messaging" },
						renameFrom: "conversations_redirect",
						scope: "mcp:apps.read",
					},
				})
				.input(OsConversationAddressSchema)
				.output(
					z.object({ destination: OsConversationAddressSchema.nullable() }),
				),
		}),
		outputs: outputsContract,
		executions: executionsContract,
		collaboration: oc.router({
			previewBlueprintAppUpdate: oc
				.route({
					method: "GET",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/blueprint-update",
					summary: "Check for an update to one app from its blueprint",
					mcp: {
						tool: "preview_blueprint_app_update",
						renameFrom: "collaboration_preview_blueprint_app_update",
						scope: "mcp:apps.write",
					},
				})
				.input(gadgetIdInput)
				.output(OsBlueprintAppUpdatePreviewSchema),
			createBlueprintAppUpdate: oc
				.route({
					method: "POST",
					path: "/workspaces/{workspaceId}/gadgets/{gadgetId}/blueprint-update",
					summary: "Prepare a draft of an app update from its blueprint",
					mcp: {
						tool: "create_blueprint_app_update",
						renameFrom: "collaboration_create_blueprint_app_update",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "list_os_collaboration_proposals",
						kind: "read",
						scope: "mcp:apps.read",
					},
				})
				.input(
					z.strictObject({
						...workspaceIdInput.shape,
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
						items: z.array(
							OsCollaborationProposalSchema.extend({
								createdByName: z.string().nullable().optional(),
							}),
						),
						truncated: z.boolean(),
						nextOffset: z.number().int().nonnegative().nullable(),
					}),
				),
			get: oc
				.route({
					method: "GET",
					path: "/collaboration-proposals/{proposalId}",
					summary: "Get one agent collaboration proposal",
					mcp: {
						tool: "get_os_collaboration_proposal",
						kind: "read",
						scope: "mcp:apps.read",
					},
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
					mcp: {
						tool: "create_os_collaboration_proposal",
						kind: "write",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "update_os_collaboration_proposal_preview",
						kind: "write",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "accept_os_collaboration_proposal",
						kind: "write",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "reject_os_collaboration_proposal",
						kind: "write",
						scope: "mcp:apps.write",
					},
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
					mcp: {
						tool: "merge_os_collaboration_proposal",
						kind: "write",
						scope: "mcp:apps.write",
					},
				})
				.input(proposalDecisionInput)
				.output(
					z.object({
						proposal: OsCollaborationProposalSchema,
						revision: z.union([OsGadgetRevisionSchema, OsOutputRevisionSchema]),
					}),
				),
		}),
		blueprints: blueprintsContract,
		inspections: oc.router({
			workspaces: oc
				.route({
					method: "GET",
					path: "/inspections/workspaces",
					summary: "List the workspaces an organization admin can inspect",
					description:
						"Every active workspace of the organization, private ones included, for its active owners and admins. Lists names only; reading one needs a recorded inspection.",
					// Workspace inspection is for a signed-in owner or admin in Tedix OS; the handlers refuse every agent and machine caller.
					mcp: { hidden: true },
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
					// Workspace inspection is for a signed-in owner or admin in Tedix OS; the handlers refuse every agent and machine caller.
					mcp: { hidden: true },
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
					// Workspace inspection is for a signed-in owner or admin in Tedix OS; the handlers refuse every agent and machine caller.
					mcp: { hidden: true },
				})
				.input(z.object({ workspaceId: z.string().uuid() }).strict())
				.output(
					z.object({ items: z.array(OsWorkspaceInspectionRecordSchema) }),
				),
		}),
	});

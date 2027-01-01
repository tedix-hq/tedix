import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	AllowWorkspaceSchedulePersonalReadResultSchema,
	CancelOsChatScheduleInputSchema,
	CancelOsTediScheduleInputSchema,
	ControlOsTediScheduleInputSchema,
	CreatedChatScheduleSchema,
	CreateOsChatScheduleInputSchema,
	CreateOsTediScheduleInputSchema,
	OsTediScheduleResultSchema,
	UpdateOsTediScheduleInputSchema,
	ListOsChatSchedulesInputSchema,
	OsChatScheduleCostSchema,
	OsChatScheduleSchema,
	UpdateOsChatScheduleInputSchema,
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
import { workspaceIdInput } from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

export const schedulesContract = oc.router({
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
			description: "Requires a signed-in person who can cancel this schedule.",
			mcp: {
				tool: "cancel_tedi_schedule",
				renameFrom: "schedules_cancel_tedi",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: [],
			},
		})
		.input(CancelOsTediScheduleInputSchema)
		.output(z.strictObject({ removed: z.boolean() })),
	controlTedi: oc
		.route({
			method: "POST",
			path: "/schedules/tedis/{tediId}/{id}/control",
			summary: "Pause, resume or run a scheduled tedi task",
			description:
				"Requires a signed-in person who owns the tedi or can update tedis. Private chat reminders and policy-managed jobs are excluded. Manual runs follow the scheduler's normal limits.",
			mcp: {
				tool: "control_tedi_schedule",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: [],
			},
		})
		.input(ControlOsTediScheduleInputSchema)
		.output(z.strictObject({ updated: z.literal(true) })),
	createTedi: oc
		.route({
			method: "POST",
			path: "/schedules/tedis/{tediId}",
			summary: "Create a recurring schedule for a tedi",
			description:
				"Creates a recurring schedule (kind cron or every) that wakes the tedi with a message in a session, the same way the tedi's own cron tool would, with the same limits: at least one minute apart, no seconds field, and a cap on jobs per tedi. A schedule with the same name is replaced. Recurring schedules stop after 30 days unless expiresAt says otherwise (at most 365 days). Include schedule.stopNotice when confirming creation. Needs permission to update tedis.",
			mcp: {
				tool: "create_tedi_schedule",
				renameFrom: "schedules_create_tedi",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: ["apps:write"],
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
				"Edits a job shown by list_os_schedules. Use keepGoing on its own to extend the stop date by 30 days, at most 365 days from now. Include schedule.stopNotice when confirming renewal. Otherwise fields you leave out stay as they are. Policy-managed and chat reminder schedules cannot be edited. Needs permission to update tedis.",
			mcp: {
				tool: "update_tedi_schedule",
				renameFrom: "schedules_update_tedi",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: ["apps:write"],
			},
		})
		.input(UpdateOsTediScheduleInputSchema)
		.output(OsTediScheduleResultSchema),
	listChat: oc
		.route({
			method: "GET",
			path: "/schedules/workspaces/{workspaceId}",
			summary: "List your reminders and repeating tasks in one workspace chat",
			description:
				"Returns only the schedules the signed-in person has in this chat, including those a tedi set for them.",
			mcp: { tool: "list_workspace_chat_schedules", scope: "mcp:apps.read" },
		})
		.input(ListOsChatSchedulesInputSchema)
		.output(z.strictObject({ items: z.array(OsChatScheduleSchema) })),
	previewChatCost: oc
		.route({
			method: "GET",
			path: "/schedules/workspaces/{workspaceId}/chat-cost",
			summary: "Preview the model cost route for a scheduled chat task",
			description:
				"Checks the current route without running the task, reserving credits, or changing the schedule. Billing figures require billing access.",
			mcp: { tool: "preview_chat_schedule_cost", scope: "mcp:apps.read" },
		})
		.input(ListOsChatSchedulesInputSchema)
		.output(OsChatScheduleCostSchema),
	createChat: oc
		.route({
			method: "POST",
			path: "/schedules/workspaces/{workspaceId}",
			summary: "Create a reminder or task in a workspace chat",
			description:
				"Requires a signed-in person who can write in the chat. Use at on the local clock for a one-time run or the first run of an interval, or calendarRepeat for a weekly or monthly schedule. Set paused to true to save without an automatic run (nextAt is null).",
			mcp: {
				tool: "create_workspace_chat_schedule",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: [],
			},
		})
		.input(CreateOsChatScheduleInputSchema)
		.output(CreatedChatScheduleSchema),
	updateChat: oc
		.route({
			method: "PATCH",
			path: "/schedules/workspaces/{workspaceId}/{id}",
			summary: "Edit, pause, resume or run your scheduled workspace task",
			description:
				"Requires the signed-in person who owns the reminder or task. Use try_once with a requestId to run a paused automation with its saved instructions. It posts in the original chat and leaves the schedule paused at its saved time. A new interval counts from now. Runs missed while paused are skipped.",
			mcp: {
				tool: "update_workspace_chat_schedule",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: [],
			},
		})
		.input(UpdateOsChatScheduleInputSchema)
		.output(z.strictObject({ updated: z.boolean() })),
	cancelChat: oc
		.route({
			method: "DELETE",
			path: "/schedules/workspaces/{workspaceId}/{id}",
			summary: "Cancel your scheduled workspace reminder or task",
			description: "Requires the signed-in person who owns the reminder.",
			mcp: {
				tool: "cancel_workspace_chat_schedule",
				renameFrom: "schedules_cancel_chat",
				scope: "mcp:apps.write",
				endpointScope: true,
				approvedMachineScopes: [],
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
				"For a scheduled skill whose item has personalRead, called by the Workspace owner while signed in: uses the owner's account already attached to the Workspace for that provider, or attaches their only connected one, and grants the skill's worker read access with the declared read-only tools only. When several accounts could be meant it is refused until one is attached. With renewGrantId (personalRead.lapsed.grantId) it instead gives that lapsed grant again, at the same level and for the same account only, and revokes the lapsed one. The grant lasts a year unless revoked (personal_resource_delegations revoke). Returns not_connected when that account is not connected.",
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
					renewGrantId: z
						.string()
						.uuid()
						.optional()
						.describe(
							"Renew this lapsed grant after its account was reconnected; providerId is then ignored",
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
});

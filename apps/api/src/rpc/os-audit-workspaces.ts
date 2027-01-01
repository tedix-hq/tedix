import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { fields, nestedId } from "./os-audit-extract";
import { OS_WORKSPACE_CONTENT_AUDIT } from "./os-audit-workspace-content";
import {
	archivedPurgeMetadata,
	factorySkillLinksMetadata,
	inputTediId,
	inputWorkspaceId,
	outputProjectLinkId,
	outputResourceId,
	outputResourceRecordId,
	outputWorkspaceId,
	resourceConnectionsMetadata,
	resourceWorkspaceMetadata,
	scheduleCancellationMetadata,
	tediScheduleCreateMetadata,
	tediScheduleUpdateMetadata,
	workspaceNameMetadata,
	workspaceProjectMetadata,
	workspaceUpdateMetadata,
} from "./os-audit-workspace-extract";
import { osAuditContract, type OsAuditRegistry } from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

/** Shared by `os-workspaces.ts`, `os-workspace-library.ts` and `os-agent-browser-chat.ts`. */
export const OS_WORKSPACES_AUDIT: OsAuditRegistry = {
	[osAuditContract]: osWorkspacesContract,
	// Which record matched; the customer's name stays out of the trail.
	"customerPages.decide": {
		action: "os.customer_page.match_decided",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			recordKind: optionalString(fields(input).kind),
			recordId: optionalString(fields(input).id),
			decision: optionalString(output.decision),
		}),
	},
	"conversations.confirmImport": {
		action: "os.conversation.imported",
		resourceType: "os_workspace",
		resourceId: ({ output }) => optionalString(output.workspaceId),
		metadata: ({ output }) => ({
			conversationId: optionalString(output.conversationId),
		}),
	},
	// Which app was asked; what came back stays in the chat.
	"conversations.startRead": {
		action: "os.conversation.read_started",
		resourceType: "os_workspace",
		resourceId: ({ output }) => optionalString(output.workspaceId),
		metadata: ({ input, output }) => ({
			appSlug: optionalString(fields(input).appSlug),
			toolName: optionalString(fields(input).toolName),
			conversationId: optionalString(output.conversationId),
		}),
	},
	"conversations.refreshImport": {
		action: "os.conversation.import_refreshed",
		resourceType: "os_workspace",
		resourceId: ({ output }) => optionalString(output.workspaceId),
		metadata: ({ output }) => ({
			conversationId: optionalString(output.conversationId),
		}),
	},
	// The message text stays out of the trail; the turn id finds the chat.
	"conversations.sendAgentBrowserMessage": {
		action: "os.agent_browser_chat.message_sent",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ output }) => ({
			conversationId: optionalString(output.conversationId),
			turnId: optionalString(output.turnId),
		}),
	},
	"conversations.deleteAgentBrowserChat": {
		action: "os.agent_browser_chat.deleted",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({ turnId: optionalString(input.turnId) }),
	},
	"conversations.declineMove": {
		action: "os.conversation.move_declined",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			conversationId: optionalString(input.conversationId),
			targetWorkspaceId: optionalString(input.targetWorkspaceId),
		}),
	},
	"conversations.sendCorrection": {
		action: "os.conversation.correction_sent",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
	},
	"conversations.move": {
		action: "os.conversation.moved",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			conversationId: optionalString(input.conversationId),
			targetWorkspaceId: optionalString(fields(output.destination).workspaceId),
			targetConversationId: optionalString(
				fields(output.destination).conversationId,
			),
		}),
	},
	"workspaces.create": {
		action: "os.workspace.created",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: workspaceNameMetadata,
	},
	"workspaces.setMemoryMode": {
		action: "os.workspace.memory_mode_changed",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ output }) => ({ mode: optionalString(output.mode) }),
	},
	"workspaces.saveMemoryPolicy": {
		action: "os.workspace.memory_policy_changed",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ output }) => ({
			layer: optionalString(output.layer),
			scopeId: optionalString(output.scopeId),
			revisionId: optionalString(output.revisionId),
		}),
	},
	"workspaces.rollbackMemoryPolicy": {
		action: "os.workspace.memory_policy_rolled_back",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			layer: optionalString(output.layer),
			scopeId: optionalString(output.scopeId),
			revisionId: optionalString(output.revisionId),
			restoredRevisionId: optionalString(input.revisionId),
		}),
	},
	"workspaces.reviewBriefMemory": {
		action: "os.workspace.brief_memory_reviewed",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			revisionId: optionalString(input.revisionId),
			decision: optionalString(input.decision),
		}),
	},
	"workspaces.personal": {
		action: "os.workspace.created",
		resourceType: "os_workspace",
		resourceId: ({ output }) =>
			output.created === true ? nestedId(output, "workspace") : [],
		metadata: workspaceNameMetadata,
	},
	"workspaces.choosePersonal": {
		action: "os.workspace.chosen_for_chats",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: workspaceNameMetadata,
	},
	"workspaces.createFromConversation": {
		action: "os.workspace.created",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: ({ input, output }) => ({
			name: fields(output.workspace).name,
			conversationId: optionalString(input.conversationId),
			movedOutputs: Array.isArray(output.movedOutputIds)
				? output.movedOutputIds.length
				: 0,
		}),
	},
	"workspaces.update": {
		action: "os.workspace.updated",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: workspaceUpdateMetadata,
	},
	"workspaces.setIcon": {
		action: "os.workspace.icon_set",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: ({ input }) => ({
			contentType: optionalString(input.contentType),
		}),
	},
	"workspaces.removeIcon": {
		action: "os.workspace.icon_removed",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
	},
	"workspaces.setDefaultTedi": {
		action: "os.workspace.default_tedi_set",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({ tediId: optionalString(input.tediId) }),
	},
	"workspaces.setAgentAccess": {
		action: "os.workspace.agent_access_set",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			machineAccess: input.machineAccess,
			highestApprovalMode: input.highestApprovalMode,
		}),
	},
	"workspaces.undoFileAction": {
		action: "os.workspace.file_action_undone",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({ approvalId: optionalString(input.approvalId) }),
	},
	"workspaces.recordUndoneChanges": {
		action: "os.workspace.changes_undone_recorded",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({ turnId: optionalString(input.turnId) }),
	},
	"workspaces.useLocalFolder": {
		action: "os.workspace.local_folder_used",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			use: input.action,
			path: optionalString(input.path),
			changeId: optionalString(input.changeId),
		}),
	},
	"workspaces.runLocalTask": {
		action: "os.workspace.local_task_used",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			use: input.action,
			turnId: optionalString(input.turnId),
		}),
	},
	"workspaces.archive": {
		action: "os.workspace.archived",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: ({ output }) => ({ name: fields(output.workspace).name }),
	},
	"workspaces.rehearseStorageRecovery": {
		action: "os.workspace.storage_recovery_rehearsed",
		resourceType: "workspace_recovery_drill",
		resourceId: ({ input }) => optionalString(input.drillId),
		metadata: ({ input, output }) => ({
			phase: input.phase,
			state: output.state,
			capturedAt: output.capturedAt,
		}),
	},
	"workspaces.restore": {
		action: "os.workspace.restored",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: ({ output }) => ({ name: fields(output.workspace).name }),
	},
	"workspaces.delete": {
		action: "os.workspace.deleted",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ output }) => ({ name: output.name }),
	},
	// One summary row per call; each deleted item gets its own row from the
	// purge itself, keyed by the item and carrying this purgeId.
	"workspaces.purgeArchived": {
		action: "os.archived_items.purged",
		resourceType: "os_archived_purge",
		resourceId: ({ output }) => optionalString(output.purgeId),
		metadata: archivedPurgeMetadata,
	},
	"workspaces.decideBlueprintUpgrade": {
		action: "os.workspace.blueprint_upgrade_decided",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
		metadata: ({ input, output }) => ({
			decision: input.decision,
			candidateRevisionId: input.candidateRevisionId,
			reason: input.reason ?? null,
			pinnedRevisionId: fields(output.decision).pinnedRevisionId ?? null,
		}),
	},
	"resources.requestFileUpload": {
		action: "os.workspace_file.upload_requested",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceId,
	},
	"resources.confirmFileUpload": {
		action: "os.workspace_file.upload_confirmed",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceRecordId,
	},
	"resources.requestAppPhotoUpload": {
		action: "os.workspace_file.upload_requested",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceId,
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			gadgetId: input.gadgetId,
		}),
	},
	"resources.confirmAppPhotoUpload": {
		action: "os.workspace_file.upload_confirmed",
		resourceType: "os_workspace_resource",
		resourceId: ({ output }) => optionalString(output.outputId),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			gadgetId: input.gadgetId,
		}),
	},
	"resources.confirmChatFileUpload": {
		action: "os.workspace_chat_file.upload_confirmed",
		resourceType: "os_workspace_chat_file",
		resourceId: outputResourceId,
	},
	"resources.saveChatFile": {
		action: "os.workspace_chat_file.saved_to_workspace",
		resourceType: "os_workspace_output",
		resourceId: ({ output }) => optionalString(output.outputId),
	},
	"resources.linkConnections": {
		action: "os.workspace_connections.linked",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: resourceConnectionsMetadata,
	},
	"resources.reviewStandingAccess": {
		action: "os.workspace_connections.standing_access_reviewed",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			resourceId: fields(input).resourceId,
			grantId: fields(output).grantId,
		}),
	},
	"resources.revokeStandingAccess": {
		action: "os.workspace_connections.standing_access_withdrawn",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({ grantId: fields(input).grantId }),
	},
	"resources.create": {
		action: "os.workspace_resource.created",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceRecordId,
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			providerId: fields(output.resource).providerId,
			resourceType: fields(output.resource).resourceType,
			connectionScope: fields(output.resource).connectionScope,
		}),
	},
	"resources.startRepositoryWork": {
		action: "os.workspace_repository_work.started",
		resourceType: "work_item",
		resourceId: ({ output }) => optionalString(output.workItemId),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			workspaceResourceId: input.resourceId,
			projectId: input.projectId,
			tediId: input.tediId,
		}),
	},
	"schedules.cancelTedi": {
		action: "os.tedi_schedule.cancelled",
		resourceType: "tedi",
		resourceId: inputTediId,
		metadata: scheduleCancellationMetadata,
	},
	"schedules.controlTedi": {
		action: "os.tedi_schedule.controlled",
		resourceType: "tedi",
		resourceId: inputTediId,
		metadata: ({ input }) => ({
			scheduleId: optionalString(input.id) ?? null,
			change: optionalString(input.action) ?? null,
		}),
	},
	"schedules.createTedi": {
		action: "os.tedi_schedule.created",
		resourceType: "tedi",
		resourceId: inputTediId,
		metadata: tediScheduleCreateMetadata,
	},
	"schedules.updateTedi": {
		action: "os.tedi_schedule.updated",
		resourceType: "tedi",
		resourceId: inputTediId,
		metadata: tediScheduleUpdateMetadata,
	},
	"schedules.createChat": {
		action: "os.workspace_schedule.created",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			conversationId: input.conversationId,
			scheduleId: output.id,
			kind: input.kind,
		}),
	},
	"schedules.updateChat": {
		action: "os.workspace_schedule.updated",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			scheduleId: optionalString(input.id) ?? null,
			change:
				optionalString(
					(input.change as { action?: unknown } | undefined)?.action,
				) ?? null,
		}),
	},
	"schedules.cancelChat": {
		action: "os.workspace_schedule.cancelled",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: scheduleCancellationMetadata,
	},
	"schedules.allowPersonalRead": {
		action: "os.workspace_personal_read.allowed",
		resourceType: "personal_resource_delegation",
		resourceId: ({ output }) => optionalString(output.grantId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			workspaceResourceId: input.resourceId,
			status: optionalString(output.status) ?? null,
		}),
	},
	"schedules.setPersonalAccess": {
		action: "os.workspace_personal_access.set",
		resourceType: "os_workspace_resource",
		resourceId: ({ input }) => optionalString(input.resourceId),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			level: optionalString(input.level) ?? null,
		}),
	},
	"schedules.runNow": {
		action: "os.workspace_skill.run_now",
		resourceType: "skill_run",
		resourceId: ({ output }) => optionalString(output.runId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			skillId: optionalString(input.skillId) ?? null,
			status: optionalString(output.status) ?? null,
		}),
	},
	"schedules.link": {
		action: "os.workspace_skill.linked",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceId,
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			skillId: optionalString(input.skillId) ?? null,
			created: output.created === true,
		}),
	},
	"schedules.unlink": {
		action: "os.workspace_skill.unlinked",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			skillId: optionalString(input.skillId) ?? null,
			removed: output.removed === true,
		}),
	},
	"schedules.linkFactorySkills": {
		action: "os.workspace_skill.backfilled",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: factorySkillLinksMetadata,
	},
	"resources.rename": {
		action: "os.workspace_resource.renamed",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceRecordId,
		metadata: resourceWorkspaceMetadata,
	},
	"resources.rebind": {
		action: "os.workspace_resource.rebound",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceRecordId,
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			providerId: fields(output.resource).providerId,
			connectionScope: fields(output.resource).connectionScope,
		}),
	},
	"resources.remove": {
		action: "os.workspace_resource.removed",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceRecordId,
		metadata: resourceWorkspaceMetadata,
	},
	"work.attachProject": {
		action: "os.workspace_project.attached",
		resourceType: "os_workspace_project",
		resourceId: outputProjectLinkId,
		metadata: workspaceProjectMetadata,
	},
	"work.removeProject": {
		action: "os.workspace_project.removed",
		resourceType: "os_workspace_project",
		resourceId: outputProjectLinkId,
		metadata: workspaceProjectMetadata,
	},

	...OS_WORKSPACE_CONTENT_AUDIT,
};

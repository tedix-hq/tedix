import { fields, nestedId, text } from "./os-audit-extract";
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
import type { OsAuditRegistry } from "./os-audit";

/** Shared by `os-workspaces.ts`, `os-workspace-library.ts` and `os-agent-browser-chat.ts`. */
export const OS_WORKSPACES_AUDIT: OsAuditRegistry = {
	"conversations.confirmImport": {
		action: "os.conversation.imported",
		resourceType: "os_workspace",
		resourceId: ({ output }) => text(output.workspaceId),
		metadata: ({ output }) => ({ conversationId: text(output.conversationId) }),
	},
	"conversations.refreshImport": {
		action: "os.conversation.import_refreshed",
		resourceType: "os_workspace",
		resourceId: ({ output }) => text(output.workspaceId),
		metadata: ({ output }) => ({ conversationId: text(output.conversationId) }),
	},
	// The message text stays out of the trail; the turn id finds the chat.
	"conversations.sendAgentBrowserMessage": {
		action: "os.agent_browser_chat.message_sent",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ output }) => ({
			conversationId: text(output.conversationId),
			turnId: text(output.turnId),
		}),
	},
	"conversations.deleteAgentBrowserChat": {
		action: "os.agent_browser_chat.deleted",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({ turnId: text(input.turnId) }),
	},
	"conversations.declineMove": {
		action: "os.conversation.move_declined",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			conversationId: text(input.conversationId),
			targetWorkspaceId: text(input.targetWorkspaceId),
		}),
	},
	"conversations.move": {
		action: "os.conversation.moved",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			conversationId: text(input.conversationId),
			targetWorkspaceId: text(fields(output.destination).workspaceId),
			targetConversationId: text(fields(output.destination).conversationId),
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
		metadata: ({ output }) => ({ mode: text(output.mode) }),
	},
	"workspaces.saveMemoryPolicy": {
		action: "os.workspace.memory_policy_changed",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ output }) => ({
			layer: text(output.layer),
			scopeId: text(output.scopeId),
			revisionId: text(output.revisionId),
		}),
	},
	"workspaces.rollbackMemoryPolicy": {
		action: "os.workspace.memory_policy_rolled_back",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			layer: text(output.layer),
			scopeId: text(output.scopeId),
			revisionId: text(output.revisionId),
			restoredRevisionId: text(input.revisionId),
		}),
	},
	"workspaces.reviewBriefMemory": {
		action: "os.workspace.brief_memory_reviewed",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			revisionId: text(input.revisionId),
			decision: text(input.decision),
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
			conversationId: text(input.conversationId),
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
		metadata: ({ input }) => ({ contentType: text(input.contentType) }),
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
		metadata: ({ input }) => ({ tediId: text(input.tediId) }),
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
		metadata: ({ input }) => ({ approvalId: text(input.approvalId) }),
	},
	"workspaces.archive": {
		action: "os.workspace.archived",
		resourceType: "os_workspace",
		resourceId: outputWorkspaceId,
	},
	"workspaces.rehearseStorageRecovery": {
		action: "os.workspace.storage_recovery_rehearsed",
		resourceType: "workspace_recovery_drill",
		resourceId: ({ input }) => text(input.drillId),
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
	},
	"workspaces.delete": {
		action: "os.workspace.deleted",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
	},
	// One summary row per call; each deleted item gets its own row from the
	// purge itself, keyed by the item and carrying this purgeId.
	"workspaces.purgeArchived": {
		action: "os.archived_items.purged",
		resourceType: "os_archived_purge",
		resourceId: ({ output }) => text(output.purgeId),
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
	"resources.confirmChatFileUpload": {
		action: "os.workspace_chat_file.upload_confirmed",
		resourceType: "os_workspace_chat_file",
		resourceId: outputResourceId,
	},
	"resources.saveChatFile": {
		action: "os.workspace_chat_file.saved_to_workspace",
		resourceType: "os_workspace_output",
		resourceId: ({ output }) => text(output.outputId),
	},
	"resources.linkConnections": {
		action: "os.workspace_connections.linked",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: resourceConnectionsMetadata,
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
		action: "os.workspace_repository_work.prepared",
		resourceType: "work_item",
		resourceId: ({ output }) => text(output.workItemId),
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
	"schedules.updateChat": {
		action: "os.workspace_schedule.updated",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input }) => ({
			scheduleId: text(input.id) ?? null,
			change:
				text((input.change as { action?: unknown } | undefined)?.action) ??
				null,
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
		resourceId: ({ output }) => text(output.grantId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			workspaceResourceId: input.resourceId,
			status: text(output.status) ?? null,
		}),
	},
	"schedules.setPersonalAccess": {
		action: "os.workspace_personal_access.set",
		resourceType: "os_workspace_resource",
		resourceId: ({ input }) => text(input.resourceId),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			level: text(input.level) ?? null,
		}),
	},
	"schedules.runNow": {
		action: "os.workspace_skill.run_now",
		resourceType: "skill_run",
		resourceId: ({ output }) => text(output.runId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			skillId: text(input.skillId) ?? null,
			status: text(output.status) ?? null,
		}),
	},
	"schedules.link": {
		action: "os.workspace_skill.linked",
		resourceType: "os_workspace_resource",
		resourceId: outputResourceId,
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			skillId: text(input.skillId) ?? null,
			created: output.created === true,
		}),
	},
	"schedules.unlink": {
		action: "os.workspace_skill.unlinked",
		resourceType: "os_workspace",
		resourceId: inputWorkspaceId,
		metadata: ({ input, output }) => ({
			skillId: text(input.skillId) ?? null,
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

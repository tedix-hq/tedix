import { fields, nestedId, text } from "./os-audit-extract";
import { OS_WORKSPACE_CONTENT_AUDIT } from "./os-audit-workspace-content";
import type { OsAuditRegistry } from "./os-audit";

/**
 * The mutable fields `workspaceUpdateSchema` actually permits
 * (`packages/api-contract/src/contracts/os-workspaces.ts`). Recording WHICH of
 * these changed is the useful audit signal; recording the caller's raw key
 * names is an injection surface, so the extractor intersects against this list
 * rather than reading the input's own keys.
 */
const WORKSPACE_UPDATE_FIELDS = [
	"name",
	"description",
	"visibility",
	"ownerUserId",
] as const;

/** Shared by `os-workspaces.ts`, `os-workspace-library.ts` and `os-agent-browser-chat.ts`. */
export const OS_WORKSPACES_AUDIT: OsAuditRegistry = {
	"conversations.confirmImport": {
		action: "os.conversation.imported",
		resourceType: "os_workspace",
		resourceId: ({ output }) => text(output.workspaceId),
		metadata: ({ output }) => ({ conversationId: text(output.conversationId) }),
	},
	// The message text stays out of the trail; the turn id finds the chat.
	"conversations.sendAgentBrowserMessage": {
		action: "os.agent_browser_chat.message_sent",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ output }) => ({
			conversationId: text(output.conversationId),
			turnId: text(output.turnId),
		}),
	},
	"conversations.deleteAgentBrowserChat": {
		action: "os.agent_browser_chat.deleted",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input }) => ({ turnId: text(input.turnId) }),
	},
	"conversations.declineMove": {
		action: "os.conversation.move_declined",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input }) => ({
			conversationId: text(input.conversationId),
			targetWorkspaceId: text(input.targetWorkspaceId),
		}),
	},
	"conversations.move": {
		action: "os.conversation.moved",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input, output }) => ({
			conversationId: text(input.conversationId),
			targetWorkspaceId: text(fields(output.destination).workspaceId),
			targetConversationId: text(fields(output.destination).conversationId),
		}),
	},
	"workspaces.create": {
		action: "os.workspace.created",
		resourceType: "os_workspace",
		resourceId: ({ output }) => nestedId(output, "workspace"),
		metadata: ({ output }) => ({ name: fields(output.workspace).name }),
	},
	"workspaces.setMemoryMode": {
		action: "os.workspace.memory_mode_changed",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ output }) => ({ mode: text(output.mode) }),
	},
	"workspaces.saveMemoryPolicy": {
		action: "os.workspace.memory_policy_changed",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ output }) => ({
			layer: text(output.layer),
			scopeId: text(output.scopeId),
			revisionId: text(output.revisionId),
		}),
	},
	"workspaces.rollbackMemoryPolicy": {
		action: "os.workspace.memory_policy_rolled_back",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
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
		resourceId: ({ input }) => text(input.workspaceId),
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
		metadata: ({ output }) => ({ name: fields(output.workspace).name }),
	},
	"workspaces.choosePersonal": {
		action: "os.workspace.chosen_for_chats",
		resourceType: "os_workspace",
		resourceId: ({ output }) => nestedId(output, "workspace"),
		metadata: ({ output }) => ({ name: fields(output.workspace).name }),
	},
	"workspaces.createFromConversation": {
		action: "os.workspace.created",
		resourceType: "os_workspace",
		resourceId: ({ output }) => nestedId(output, "workspace"),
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
		resourceId: ({ output }) => nestedId(output, "workspace"),
		// Intersected with the contract's OWN field set, never the raw input's
		// keys. This middleware sits ABOVE `.input()`, so `Object.keys(input)`
		// is pre-validation: keys zod would strip still reached the row. A
		// caller could name a field `ssn 123-45-6789 jane@acme.example` — or
		// 20 KB of padding — and have it persist verbatim in an
		// operator-readable audit row for the full 90-day retention window.
		// Values never leaked, but caller-chosen KEY NAMES did.
		metadata: ({ input }) => ({
			changed: WORKSPACE_UPDATE_FIELDS.filter((field) =>
				Object.hasOwn(fields(input), field),
			),
		}),
	},
	"workspaces.setIcon": {
		action: "os.workspace.icon_set",
		resourceType: "os_workspace",
		resourceId: ({ output }) => nestedId(output, "workspace"),
		metadata: ({ input }) => ({ contentType: text(input.contentType) }),
	},
	"workspaces.removeIcon": {
		action: "os.workspace.icon_removed",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
	},
	"workspaces.setDefaultTedi": {
		action: "os.workspace.default_tedi_set",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input }) => ({ tediId: text(input.tediId) }),
	},
	"workspaces.setAgentAccess": {
		action: "os.workspace.agent_access_set",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input }) => ({
			machineAccess: input.machineAccess,
			highestApprovalMode: input.highestApprovalMode,
		}),
	},
	"workspaces.undoFileAction": {
		action: "os.workspace.file_action_undone",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input }) => ({ approvalId: text(input.approvalId) }),
	},
	"workspaces.archive": {
		action: "os.workspace.archived",
		resourceType: "os_workspace",
		resourceId: ({ output }) => nestedId(output, "workspace"),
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
		resourceId: ({ output }) => nestedId(output, "workspace"),
	},
	"workspaces.delete": {
		action: "os.workspace.deleted",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
	},
	// One summary row per call; each deleted item gets its own row from the
	// purge itself, keyed by the item and carrying this purgeId.
	"workspaces.purgeArchived": {
		action: "os.archived_items.purged",
		resourceType: "os_archived_purge",
		resourceId: ({ output }) => text(output.purgeId),
		metadata: ({ output }) => {
			const counts = (kind: string) => {
				const tally = fields(output[kind]);
				return Object.keys(tally).length === 0
					? undefined
					: {
							examined: tally.examined,
							eligible: tally.eligible,
							deleted: tally.deleted,
							skipped: tally.skipped,
							remaining: tally.remaining,
						};
			};
			return {
				dryRun: output.dryRun,
				complete: output.complete,
				stoppedBy: output.stoppedBy,
				workspaces: counts("workspaces"),
				outputs: counts("outputs"),
				conversations: counts("conversations"),
			};
		},
	},
	"workspaces.decideBlueprintUpgrade": {
		action: "os.workspace.blueprint_upgrade_decided",
		resourceType: "os_workspace",
		resourceId: ({ output }) => nestedId(output, "workspace"),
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
		resourceId: ({ output }) => text(output.resourceId),
	},
	"resources.confirmFileUpload": {
		action: "os.workspace_file.upload_confirmed",
		resourceType: "os_workspace_resource",
		resourceId: ({ output }) => nestedId(output, "resource"),
	},
	"resources.confirmChatFileUpload": {
		action: "os.workspace_chat_file.upload_confirmed",
		resourceType: "os_workspace_chat_file",
		resourceId: ({ output }) => text(output.resourceId),
	},
	"resources.saveChatFile": {
		action: "os.workspace_chat_file.saved_to_workspace",
		resourceType: "os_workspace_output",
		resourceId: ({ output }) => text(output.outputId),
	},
	"resources.linkConnections": {
		action: "os.workspace_connections.linked",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input, output }) => ({
			requestedCount: Array.isArray(input.connections)
				? input.connections.length
				: 0,
			addedCount: Array.isArray(output.added) ? output.added.length : 0,
			failedCount: Array.isArray(output.failed) ? output.failed.length : 0,
		}),
	},
	"resources.create": {
		action: "os.workspace_resource.created",
		resourceType: "os_workspace_resource",
		resourceId: ({ output }) => nestedId(output, "resource"),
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
		resourceId: ({ input }) => text(input.tediId),
		metadata: ({ output }) => ({ removed: output.removed === true }),
	},
	"schedules.createTedi": {
		action: "os.tedi_schedule.created",
		resourceType: "tedi",
		resourceId: ({ input }) => text(input.tediId),
		metadata: ({ input, output }) => ({
			scheduleId: text(fields(output.schedule).id),
			name: text(input.name),
			kind: text(input.kind),
			expr: text(input.expr) ?? null,
			everyMs: typeof input.everyMs === "number" ? input.everyMs : null,
			session: text(input.session) ?? null,
			replacedCount: Array.isArray(output.replacedIds)
				? output.replacedIds.length
				: 0,
		}),
	},
	"schedules.updateTedi": {
		action: "os.tedi_schedule.updated",
		resourceType: "tedi",
		resourceId: ({ input }) => text(input.tediId),
		metadata: ({ input, output }) => ({
			scheduleId: text(fields(output.schedule).id),
			changed: [
				"name",
				"kind",
				"expr",
				"tz",
				"everyMs",
				"message",
				"session",
				"expiresAt",
			].filter((key) => input[key] !== undefined),
		}),
	},
	"schedules.cancelChat": {
		action: "os.workspace_schedule.cancelled",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ output }) => ({ removed: output.removed === true }),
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
		resourceId: ({ output }) => text(output.resourceId),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			skillId: text(input.skillId) ?? null,
			created: output.created === true,
		}),
	},
	"schedules.unlink": {
		action: "os.workspace_skill.unlinked",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ input, output }) => ({
			skillId: text(input.skillId) ?? null,
			removed: output.removed === true,
		}),
	},
	"schedules.linkFactorySkills": {
		action: "os.workspace_skill.backfilled",
		resourceType: "os_workspace",
		resourceId: ({ input }) => text(input.workspaceId),
		metadata: ({ output }) => ({
			dryRun: output.dryRun === true,
			linkedSkillIds: Array.isArray(output.items)
				? output.items
						.map(fields)
						.filter((item) => item.status === "linked")
						.map((item) => text(item.skillId))
						.filter(Boolean)
				: [],
		}),
	},
	"resources.rename": {
		action: "os.workspace_resource.renamed",
		resourceType: "os_workspace_resource",
		resourceId: ({ output }) => nestedId(output, "resource"),
		metadata: ({ input }) => ({ workspaceId: input.workspaceId }),
	},
	"resources.rebind": {
		action: "os.workspace_resource.rebound",
		resourceType: "os_workspace_resource",
		resourceId: ({ output }) => nestedId(output, "resource"),
		metadata: ({ input, output }) => ({
			workspaceId: input.workspaceId,
			providerId: fields(output.resource).providerId,
			connectionScope: fields(output.resource).connectionScope,
		}),
	},
	"resources.remove": {
		action: "os.workspace_resource.removed",
		resourceType: "os_workspace_resource",
		resourceId: ({ output }) => nestedId(output, "resource"),
		metadata: ({ input }) => ({ workspaceId: input.workspaceId }),
	},
	"work.attachProject": {
		action: "os.workspace_project.attached",
		resourceType: "os_workspace_project",
		resourceId: ({ output }) => nestedId(output, "link"),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			projectId: input.projectId,
		}),
	},
	"work.removeProject": {
		action: "os.workspace_project.removed",
		resourceType: "os_workspace_project",
		resourceId: ({ output }) => nestedId(output, "link"),
		metadata: ({ input }) => ({
			workspaceId: input.workspaceId,
			projectId: input.projectId,
		}),
	},

	...OS_WORKSPACE_CONTENT_AUDIT,
};

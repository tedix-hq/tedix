/**
 * The Durable Object classes this Worker exports. Their code is most of the
 * Worker's start-up time, so each class loads with its first object.
 */
import { deferredObject } from "./deferred-object";
import type { WorkspaceDO as Workspace } from "./do";
import type { OrganizationInteractionStore as InteractionStore } from "./organization-interaction-store";
import type { OrganizationLogStore as LogStore } from "./organization-log";
import type { WorkspacePiFacet as PiFacet } from "./workspace-pi-facet";
import type { WorkspaceSandboxRunner as SandboxRunner } from "./workspace-sandbox-runner";

export class WorkspaceDO extends deferredObject<Workspace>(
	async () => (await import("./do")).WorkspaceDO,
	{
		agentBrowserChat: true,
		alarm: true,
		appendTurnEvent: true,
		archiveConversation: true,
		assertWorkspacePiTurn: true,
		awaitTurn: true,
		beginWorkspacePiModelCall: true,
		billingReadCounts: true,
		callBinding: true,
		cancelPersonSchedule: true,
		cancelTurn: true,
		changePersonSchedule: true,
		completeOutputTransfer: true,
		confirmDocumentTransfer: true,
		conversationImportCursor: true,
		conversationRedirect: true,
		copyGadgetExecutionOutput: true,
		decideApproval: true,
		decideApprovals: true,
		deleteConversation: true,
		deliverConversationWorkChanges: true,
		describe: true,
		endCodeRun: true,
		exportChangeRecords: true,
		exportMemory: true,
		fetch: true,
		findChatImports: true,
		finishConversationImport: true,
		forgetPersonChatWorkspace: true,
		hasConversation: true,
		hasPersonChat: true,
		existingConversations: true,
		importConversationPage: true,
		importDocumentTransfer: true,
		importExternalConversation: true,
		importMemoryRevisions: true,
		listConversationTurnIds: true,
		listConversations: true,
		listPersonChats: true,
		listPersonChatsBefore: true,
		listPersonChatWorkspaces: true,
		listPersonSchedules: true,
		memory: true,
		moveConversation: true,
		outputQuery: true,
		ownedMemory: true,
		ownedMemoryProjection: true,
		ownedTediMemory: true,
		ownedTediMemoryMove: true,
		personChatApprovals: true,
		personChatSequence: true,
		prepareDocumentTransfer: true,
		readBrief: true,
		readChangeRecords: true,
		readEvents: true,
		readFileActionUndo: true,
		readGadgetExecutionOutput: true,
		readLedger: true,
		readParentChat: true,
		readMessages: true,
		readTurn: true,
		rebuildPersonChats: true,
		reconcileActivity: true,
		recordPersonChats: true,
		refreshChatImport: true,
		refreshOutputProjection: true,
		rehearseStorageRecovery: true,
		removeDocumentTransfer: true,
		renameConversation: true,
		replayActivity: true,
		reportAgentRun: true,
		reviewBriefMemory: true,
		savedTurnCounts: true,
		saveTurnProgress: true,
		scheduleWorkspacePiWake: true,
		seedLocalDemo: true,
		sendTurn: true,
		setApprovalMode: true,
		setMemoryMode: true,
		startCodeRun: true,
		transferOutput: true,
		webSocketClose: true,
		webSocketError: true,
		webSocketMessage: true,
		workspacePiApprovalProgress: true,
		workspacePiRunnerQueue: true,
		workspacePiRunnerRead: true,
		workspacePiRunnerState: true,
		workspaceSkillCollaboration: true,
	},
) {}

export class WorkspacePiFacet extends deferredObject<PiFacet>(
	async () => (await import("./workspace-pi-facet")).WorkspacePiFacet,
	{
		billingReadCounts: true,
		drive: true,
		notifyApproval: true,
		run: true,
		savedTurnState: true,
		stop: true,
	},
) {}

export class OrganizationLogStore extends deferredObject<LogStore>(
	async () => (await import("./organization-log")).OrganizationLogStore,
	{
		alarm: true,
		billingReadCounts: true,
		organizationAuditAppend: true,
		organizationAuditGet: true,
		organizationLogAppend: true,
		organizationLogCheckpoints: true,
		organizationLogGet: true,
		organizationLogList: true,
		organizationLogRange: true,
		organizationLogRetention: true,
	},
) {}

export class OrganizationInteractionStore extends deferredObject<InteractionStore>(
	async () =>
		(await import("./organization-interaction-store"))
			.OrganizationInteractionStore,
	{
		billingReadCounts: true,
		machineCallCreate: true,
		machineCallRead: true,
		machineCallsList: true,
		machineClaim: true,
		machineCommandRecover: true,
		machineCommandStop: true,
		machineLeaseAcquire: true,
		machineStateExport: true,
		machineStateRestore: true,
		machineTediCalls: true,
		readWorkstationLeaseRefs: true,
		saveWorkstationLeaseRefs: true,
	},
) {}

export class WorkspaceSandboxRunner extends deferredObject<SandboxRunner>(
	async () =>
		(await import("./workspace-sandbox-runner")).WorkspaceSandboxRunner,
	{ run: true },
) {}

import { readOwnedRuntimeWorkflow } from "./runtime-workflow-diagnostic";
import type { RuntimeChannelsHost } from "./runtime-channels-host";
import { identityValue, unknownRecord } from "./facet-turn-context";
import type { RuntimeRequestHost } from "./runtime-request-host";
import type { AgentTediDO } from "./do";

/**
 * Public path the Telegram messenger webhook is served on. The parent Worker
 * (apps/tedi-runtime/src/index.ts) forwards this path to the DO unauthenticated
 * (the Telegram adapter verifies its configured webhook secret). PiTelegram owns
 * durable submission and delivery recovery.
 */
const TELEGRAM_WEBHOOK_PATH = "/webhooks/telegram";

// Each adapter exposes only the operations in its host contract. Indexed access
// keeps internal fields private on the DO while preserving live reads and writes.

export function channelsHost(parent: AgentTediDO): RuntimeChannelsHost {
	return {
		ensureIdentity: (...args) => parent["ensureIdentity"](...args),
		get state() {
			return parent.state;
		},
		get name() {
			return parent.name;
		},
		get sessionHarness() {
			return parent["sessionHarness"];
		},
		completeEmailTurn: (...args) => parent["completeEmailTurn"](...args),
		get activeEmailReplyRecipients() {
			return parent["activeEmailReplyRecipients"];
		},
		get ctx() {
			return parent["ctx"];
		},
		get env() {
			return parent["env"];
		},
		queue: (...args) => parent["queue"](...args),
		dispatchTurnMemoryEffects: (...args) =>
			parent["dispatchTurnMemoryEffects"](...args),
		enqueueCompaction: (...args) => parent["enqueueCompaction"](...args),
		replyToEmail: (...args) => parent.replyToEmail(...args),
		getMcpRuntime: (...args) => parent["getMcpRuntime"](...args),
		getPlatformClient: (...args) => parent["getPlatformClient"](...args),
		workspaceAiTools: (...args) => parent["workspaceAiTools"](...args),
		browserAiTools: (...args) => parent["browserAiTools"](...args),
		skillReadTool: (...args) => parent["skillReadTool"](...args),
		durableCodemodeAiTools: (...args) =>
			parent["durableCodemodeAiTools"](...args),
		cronAiTool: (...args) => parent["cronAiTool"](...args),
		workstationAiTool: (...args) => parent["workstationAiTool"](...args),
		objectStoreAiTools: (...args) => parent["objectStoreAiTools"](...args),
		r2SqlAiTool: (...args) => parent["r2SqlAiTool"](...args),
		runConversationFacetTurn: (...args) =>
			parent["runConversationFacetTurn"](...args),
		effectiveStepCeiling: (...args) => parent["effectiveStepCeiling"](...args),
		acceptRuntimeTurn: (...args) => parent["acceptRuntimeTurn"](...args),
		resolveAttachmentTurn: (...args) =>
			parent["resolveAttachmentTurn"](...args),
		get chatStreamHub() {
			return parent["chatStreamHub"];
		},
		cognitiveAddenda: (...args) => parent["cognitiveAddenda"](...args),
		get activeTurnBinding() {
			return parent["activeTurnBinding"];
		},
		set activeTurnBinding(value) {
			parent["activeTurnBinding"] = value;
		},
		streamConversationFacetTurn: (...args) =>
			parent["streamConversationFacetTurn"](...args),
		clearActiveTurn: (...args) => parent["clearActiveTurn"](...args),
		onLedgerMirror: (...args) => parent.onLedgerMirror(...args),
		runtimeAdmission: (...args) => parent["runtimeAdmission"](...args),
		emitFailureTraceBundle: (...args) =>
			parent["emitFailureTraceBundle"](...args),
		mirrorFailedTurn: (...args) => parent["mirrorFailedTurn"](...args),
		sseControllerSink: (...args) => parent["sseControllerSink"](...args),
		get pageToolBroker() {
			return parent["pageToolBroker"];
		},
		get sseFrameEncoder() {
			return parent["sseFrameEncoder"];
		},
		set sseFrameEncoder(value) {
			parent["sseFrameEncoder"] = value;
		},
	};
}

export function requestHost(parent: AgentTediDO): RuntimeRequestHost {
	return {
		handlePoppy: (request) => parent["poppy"].handle(request),
		sessionObjectivePilotInstance: () =>
			(parent["sessionObjectivePilotInstanceId"] ??= crypto.randomUUID()),
		hintsFromHeaders: (...args) => parent["hintsFromHeaders"](...args),
		ensureIdentity: (...args) => parent["ensureIdentity"](...args),
		get state() {
			return parent.state;
		},
		subAgent: (...args) => parent.subAgent(...args),
		nativeTelegram: (...args) => parent["nativeTelegram"](...args),
		get env() {
			return parent["env"];
		},
		browserTakeoverStatus: (...args) =>
			parent["browserTakeoverStatus"](...args),
		browserLoginSession: (...args) => parent["browserLoginSession"](...args),
		get runtimeConfigCache() {
			return parent["runtimeConfigCache"];
		},
		setState: (...args) => parent["setState"](...args),
		get cronReconcileDone() {
			return parent["cronReconcileDone"];
		},
		set cronReconcileDone(value) {
			parent["cronReconcileDone"] = value;
		},
		reconcilePolicyPackCrons: (...args) =>
			parent["reconcilePolicyPackCrons"](...args),
		resumeChatStream: (...args) => parent["resumeChatStream"](...args),
		streamChatTurn: (...args) => parent["streamChatTurn"](...args),
		getMcpRuntime: (...args) => parent["getMcpRuntime"](...args),
		imageCleanupJournal: (...args) => parent["imageCleanupJournal"](...args),
		isWorkflowRunCanceled: (...args) =>
			parent["isWorkflowRunCanceled"](...args),
		get sessionRepo() {
			return parent["sessionRepo"];
		},
		getPlatformClient: (...args) => parent["getPlatformClient"](...args),
		acceptRuntimeTurn: (...args) => parent["acceptRuntimeTurn"](...args),
		assertChatTurnActive: (...args) => parent.assertChatTurnActive(...args),
		resolveAttachmentTurn: (...args) =>
			parent["resolveAttachmentTurn"](...args),
		prepareWorkflowImages: (...args) =>
			parent["prepareWorkflowImages"](...args),
		recordWorkflowDispatch: (...args) =>
			parent["recordWorkflowDispatch"](...args),
		clearWorkflowDispatch: (...args) =>
			parent["clearWorkflowDispatch"](...args),
		dispatchAdmittedChatWorkflow: (...args) =>
			parent["dispatchAdmittedChatWorkflow"](...args),
		get name() {
			return parent.name;
		},
		reconcileChatWorkflowTerminal: (...args) =>
			parent.reconcileChatWorkflowTerminal(...args),
		runDurableChatTurn: (...args) => parent["runDurableChatTurn"](...args),
		getTools: (...args) => parent.getTools(...args),
		recordWorkflowCancellation: (...args) =>
			parent["recordWorkflowCancellation"](...args),
		get activeTurnAborts() {
			return parent["activeTurnAborts"];
		},
		cascadeCancelFanout: (...args) => parent["cascadeCancelFanout"](...args),
		get pageToolBroker() {
			return parent["pageToolBroker"];
		},
		get ctx() {
			return parent["ctx"];
		},
		dispatchIndependentWorkItem: (...args) =>
			parent.dispatchIndependentWorkItem(...args),
		get liveWorkItemSlots() {
			return parent["liveWorkItemSlots"];
		},
		repoCommitDrainTool: (...args) => parent["repoCommitDrainTool"](...args),
		getSqlRunner: (...args) => parent["getSqlRunner"](...args),
		meshInject: (...args) => parent["meshInject"](...args),
		landVoiceRecap: (...args) => parent["landVoiceRecap"](...args),
		readMessagesForSession: (...args) =>
			parent["readMessagesForSession"](...args),
		computerWorkspace: (...args) => parent["computerWorkspace"](...args),
		runDurableCode: (...args) => parent["runDurableCode"](...args),
		searchDurableCode: (...args) => parent["searchDurableCode"](...args),
		describeDurableCode: (...args) => parent["describeDurableCode"](...args),
		getDurableCodeExecution: (...args) =>
			parent["getDurableCodeExecution"](...args),
		listDurableCodeExecutions: (...args) =>
			parent["listDurableCodeExecutions"](...args),
		approveDurableCodeExecution: (...args) =>
			parent["approveDurableCodeExecution"](...args),
		rejectDurableCodeExecution: (...args) =>
			parent["rejectDurableCodeExecution"](...args),
		rollbackDurableCodeExecution: (...args) =>
			parent["rollbackDurableCodeExecution"](...args),
		get computerCodeRouting() {
			return parent["computerCodeRouting"];
		},
		getDurableCodemodeRuntime: (...args) =>
			parent["getDurableCodemodeRuntime"](...args),
		brainAuditTool: (...args) => parent["brainAuditTool"](...args),
		readConversationForSession: (...args) =>
			parent["readConversationForSession"](...args),
		readConversationSummaryForSession: (...args) =>
			parent["readConversationSummaryForSession"](...args),
		cronTool: (...args) => parent["cronTool"](...args),
		repoCommitProposeTool: (...args) =>
			parent["repoCommitProposeTool"](...args),
		computerEnvironment: (...args) => parent["computerEnvironment"](...args),
		repoCommitStatusTool: (...args) => parent["repoCommitStatusTool"](...args),
		listArtifactFilesTool: (...args) =>
			parent["listArtifactFilesTool"](...args),
		readArtifactFileTool: (...args) => parent["readArtifactFileTool"](...args),
		readOwnedRuntimeWorkflow: (runId) =>
			import("@tedix/db/core-store/scope").then(({ withCoreStore }) =>
				withCoreStore(parent["env"], () =>
					readOwnedRuntimeWorkflow({
						runId,
						tediId: parent.state.tediId,
						orgId: parent.state.orgId,
						agentName: parent.name,
						env: parent["env"],
						storage: parent["ctx"].storage,
					}),
				),
			),
		writeArtifactFileTool: (...args) =>
			parent["writeArtifactFileTool"](...args),
		workstationAiTool: (...args) => parent["workstationAiTool"](...args),
		drainPendingCodemodeExecutions: (...args) =>
			parent["drainPendingCodemodeExecutions"](...args),
		proposeCodemodeExecuteApproval: (...args) =>
			parent["proposeCodemodeExecuteApproval"](...args),
		onDailyLogFlush: (...args) => parent.onDailyLogFlush(...args),
		get dynamicAgents() {
			return parent.dynamicAgents;
		},
		ensureBrainDigestLoaded: (...args) =>
			parent["ensureBrainDigestLoaded"](...args),
		get brainDigest() {
			return parent["brainDigest"];
		},
		ensureDirectivesLoaded: (...args) =>
			parent["ensureDirectivesLoaded"](...args),
		get compiledDirectives() {
			return parent["compiledDirectives"];
		},
		prepareCompaction: (...args) => parent["prepareCompaction"](...args),
		runCompaction: (...args) => parent["runCompaction"](...args),
		agentMemoryProfile: (...args) => parent["agentMemoryProfile"](...args),
		listSchedules: (...args) => parent.listSchedules(...args),
		get eventOutbox() {
			return parent["eventOutbox"];
		},
		getCrystallizationStore: (...args) =>
			parent["getCrystallizationStore"](...args),
		get activeTurnBinding() {
			return parent["activeTurnBinding"];
		},
		get directivesLoaded() {
			return parent["directivesLoaded"];
		},
		r2SqlEnv: (...args) => parent["r2SqlEnv"](...args),
		cancelSchedule: (...args) => parent.cancelSchedule(...args),
		dequeueAllByCallback: (...args) => parent["dequeueAllByCallback"](...args),
		dequeueAll: (...args) => parent["dequeueAll"](...args),
		TELEGRAM_WEBHOOK_PATH,
		unknownRecord,
		identityValue,
	};
}

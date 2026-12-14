import { readOwnedRuntimeWorkflow } from "./runtime-workflow-diagnostic";
import { loadAttachmentImageFacts } from "./attachment-image-route";
import { type RuntimeChannelsHost } from "./runtime-channels";
import { type RuntimeCronHost } from "./runtime-cron";
import { identityValue, unknownRecord } from "./facet-turn-context";
import {
	type RuntimeFacetTurnsHost,
	workflowEvent,
} from "./runtime-facet-turns";
import { type RuntimeMemoryHost } from "./runtime-memory";
import { MAX_PENDING_TRACE_IDS } from "./runtime-state";
import { type RuntimeParentTurnsHost } from "./runtime-parent-turns";
import { type RuntimeRepositoryHost } from "./runtime-repository";
import type { RuntimeRequestHost } from "./runtime-request-handler";
import { type RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import { type RuntimeTraceHost } from "./runtime-trace";
import { type RuntimeWorkflowHost } from "./runtime-workflow";
import { type RuntimeWorkstationHost } from "./runtime-workstation";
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
export const runtimeHosts = {
	parentTurnsHost(parent: AgentTediDO): RuntimeParentTurnsHost {
		return {
			get parentPath() {
				return parent["parentPath"];
			},
			get state() {
				return parent.state;
			},
			get env() {
				return parent["env"];
			},
			get nativeTelegramConfigKey() {
				return parent["nativeTelegramConfigKey"];
			},
			set nativeTelegramConfigKey(value) {
				parent["nativeTelegramConfigKey"] = value;
			},
			get nativeTelegramInstance() {
				return parent["nativeTelegramInstance"];
			},
			set nativeTelegramInstance(value) {
				parent["nativeTelegramInstance"] = value;
			},
			parentServiceAdmission: (...args) =>
				parent["parentServiceAdmission"](...args),
			get ctx() {
				return parent["ctx"];
			},
			get subAgent() {
				return parent.subAgent.bind(parent);
			},
			get startFiber() {
				return parent["startFiber"].bind(parent);
			},
			get resolveFiber() {
				return parent["resolveFiber"].bind(parent);
			},
			streamChatTurn: (...args) => parent["streamChatTurn"](...args),
			get activeTurnAborts() {
				return parent["activeTurnAborts"];
			},
			get liveWorkItemSlots() {
				return parent["liveWorkItemSlots"];
			},
			clearFanoutSlot: (...args) => parent["clearFanoutSlot"](...args),
			get runtimeConfigCache() {
				return parent["runtimeConfigCache"];
			},
			get activeTurnBinding() {
				return parent["activeTurnBinding"];
			},
			set activeTurnBinding(value) {
				parent["activeTurnBinding"] = value;
			},
			assertChatTurnActive: (...args) => parent.assertChatTurnActive(...args),
			runtimeAdmission: (...args) => parent["runtimeAdmission"](...args),
			get platformClient() {
				return parent["platformClient"];
			},
			set platformClient(value) {
				parent["platformClient"] = value;
			},
			get setState() {
				return parent["setState"].bind(parent);
			},
			loadTediGovernance: (...args) => parent["loadTediGovernance"](...args),
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			maybeReconcileCrons: (...args) => parent["maybeReconcileCrons"](...args),
			get name() {
				return parent.name;
			},
			resolveIdentityFromD1: (...args) =>
				parent["resolveIdentityFromD1"](...args),
			get mcpRuntime() {
				return parent["mcpRuntime"];
			},
			set mcpRuntime(value) {
				parent["mcpRuntime"] = value;
			},
			loadTelegramChannel: (...args) => parent["loadTelegramChannel"](...args),
			modelOverrideForSurface: (...args) =>
				parent["modelOverrideForSurface"](...args),
			ensureModelPolicy: (...args) => parent["ensureModelPolicy"](...args),
			parentServiceRunId: (...args) => parent["parentServiceRunId"](...args),
			imageCleanupJournal: (...args) => parent["imageCleanupJournal"](...args),
			onDailyLogFlush: (...args) => parent.onDailyLogFlush(...args),
			onCompileDirectives: (...args) => parent.onCompileDirectives(...args),
			onCompileBrainDigest: (...args) => parent.onCompileBrainDigest(...args),
			onAuditCorpus: (...args) => parent.onAuditCorpus(...args),
			onRefreshSkillGuidance: (...args) =>
				parent.onRefreshSkillGuidance(...args),
			runtimeReceiptHash: (...args) => parent["runtimeReceiptHash"](...args),
			completeRuntimeTurn: (...args) => parent["completeRuntimeTurn"](...args),
			get runWorkflow() {
				return parent.runWorkflow.bind(parent);
			},
			get selfPath() {
				return parent.selfPath;
			},
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			effectiveStepCeiling: (...args) =>
				parent["effectiveStepCeiling"](...args),
			isEphemeralConversation: (...args) =>
				parent["isEphemeralConversation"](...args),
			resolveTurnTelemetry: (...args) =>
				parent["resolveTurnTelemetry"](...args),
			get stepEventSequence() {
				return parent["stepEventSequence"];
			},
			bufferToolStep: (...args) => parent["bufferToolStep"](...args),
			get eventOutbox() {
				return parent["eventOutbox"];
			},
			recordStepEvent: (...args) => parent["recordStepEvent"](...args),
			peekTotalTokens: (...args) => parent["peekTotalTokens"](...args),
			peekPendingToolSteps: (...args) =>
				parent["peekPendingToolSteps"](...args),
			enqueueLedgerOutbox: (...args) => parent["enqueueLedgerOutbox"](...args),
			emitTraceBundleForRun: (...args) =>
				parent["emitTraceBundleForRun"](...args),
			get schedule() {
				return parent.schedule.bind(parent);
			},
			get sessionRepo() {
				return parent["sessionRepo"];
			},
			messagesForSession: (...args) => parent["messagesForSession"](...args),
			readMessagesForSession: (...args) =>
				parent["readMessagesForSession"](...args),
			readConversationForSession: (...args) =>
				parent["readConversationForSession"](...args),
		};
	},
	toolAuthorityHost(parent: AgentTediDO): RuntimeToolAuthorityHost {
		return {
			get mcpRuntime() {
				return parent["mcpRuntime"];
			},
			set mcpRuntime(value) {
				parent["mcpRuntime"] = value;
			},
			get state() {
				return parent.state;
			},
			get env() {
				return parent["env"];
			},
			get publishRuntimeObservation() {
				return parent["publishRuntimeObservation"];
			},
			computerWorkspace: (...args) => parent["computerWorkspace"](...args),
			getMcpRuntime: (...args) => parent["getMcpRuntime"](...args),
			computerEnvironment: (...args) => parent["computerEnvironment"](...args),
			get computerCodeRouting() {
				return parent["computerCodeRouting"];
			},
			get ctx() {
				return parent["ctx"];
			},
			get eventOutbox() {
				return parent["eventOutbox"];
			},
			getDurableCodemodeRuntime: (...args) =>
				parent["getDurableCodemodeRuntime"](...args),
			proposeCodemodeExecuteApproval: (...args) =>
				parent["proposeCodemodeExecuteApproval"](...args),
			recordDurableCodemodeResult: (...args) =>
				parent["recordDurableCodemodeResult"](...args),
			scheduleCodemodeApprovalRepair: (...args) =>
				parent["scheduleCodemodeApprovalRepair"](...args),
			get activeTurnBinding() {
				return parent["activeTurnBinding"];
			},
			get schedule() {
				return parent.schedule.bind(parent);
			},
			resolveIdentityFromD1: (...args) =>
				parent["resolveIdentityFromD1"](...args),
			getSqlRunner: (...args) => parent["getSqlRunner"](...args),
			getBrowserSession: (...args) => parent["getBrowserSession"](...args),
			browserHostnamePolicies: (...args) =>
				parent["browserHostnamePolicies"](...args),
			enforceBrowserTakeoverGate: (...args) =>
				parent["enforceBrowserTakeoverGate"](...args),
			recordBrowserEgressDenial: (...args) =>
				parent["recordBrowserEgressDenial"](...args),
			getBrowserBudgetStore: (...args) =>
				parent["getBrowserBudgetStore"](...args),
			get tediBrowser() {
				return parent["tediBrowser"];
			},
			requestBrowserTakeover: (...args) =>
				parent["requestBrowserTakeover"](...args),
			browserTakeoverStatus: (...args) =>
				parent["browserTakeoverStatus"](...args),
			get browserSession() {
				return parent["browserSession"];
			},
			set browserSession(value) {
				parent["browserSession"] = value;
			},
			resolveTurnTelemetry: (...args) =>
				parent["resolveTurnTelemetry"](...args),
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			runDurableCode: (...args) => parent["runDurableCode"](...args),
			searchDurableCode: (...args) => parent["searchDurableCode"](...args),
			describeDurableCode: (...args) => parent["describeDurableCode"](...args),
			getDurableCodeExecution: (...args) =>
				parent["getDurableCodeExecution"](...args),
			listDurableCodeExecutions: (...args) =>
				parent["listDurableCodeExecutions"](...args),
			workspaceAiTools: (...args) => parent["workspaceAiTools"](...args),
			browserAiTools: (...args) => parent["browserAiTools"](...args),
			skillReadTool: (...args) => parent["skillReadTool"](...args),
			durableCodemodeAiTools: (...args) =>
				parent["durableCodemodeAiTools"](...args),
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			cronAiTool: (...args) => parent["cronAiTool"](...args),
			workstationAiTool: (...args) => parent["workstationAiTool"](...args),
			objectStoreAiTools: (...args) => parent["objectStoreAiTools"](...args),
			r2SqlAiTool: (...args) => parent["r2SqlAiTool"](...args),
		};
	},
	workstationHost(parent: AgentTediDO): RuntimeWorkstationHost {
		return {
			owner: parent,
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			get state() {
				return parent.state;
			},
			get env() {
				return parent["env"];
			},
			resolveWorkstationTurnBinding: (...args) =>
				parent["resolveWorkstationTurnBinding"](...args),
			readLatestWorkstationProvisioningFiber: (...args) =>
				parent["readLatestWorkstationProvisioningFiber"](...args),
			startWorkstationProvisioningFiber: (...args) =>
				parent["startWorkstationProvisioningFiber"](...args),
			get inspectFiberByKey() {
				return parent.inspectFiberByKey.bind(parent);
			},
			get listFibers() {
				return parent.listFibers.bind(parent);
			},
			get startFiber() {
				return parent["startFiber"].bind(parent);
			},
			reconcileWorkstationUntilSettled: (...args) =>
				parent["reconcileWorkstationUntilSettled"](...args),
			recordWorkstationProcessArtifactRows: (...args) =>
				parent["recordWorkstationProcessArtifactRows"](...args),
			readWorkstationProcessTool: (...args) =>
				parent["readWorkstationProcessTool"](...args),
			cancelWorkstationProcessTool: (...args) =>
				parent["cancelWorkstationProcessTool"](...args),
			get activeTurnBinding() {
				return parent["activeTurnBinding"];
			},
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			recordPendingTraceIds: (...args) =>
				parent["recordPendingTraceIds"](...args),
			computerWorkspace: (...args) => parent["computerWorkspace"](...args),
			get ctx() {
				return parent["ctx"];
			},
			requestWorkstationTool: (...args) =>
				parent["requestWorkstationTool"](...args),
			releaseWorkstationTool: (...args) =>
				parent["releaseWorkstationTool"](...args),
			readWorkstationStatusTool: (...args) =>
				parent["readWorkstationStatusTool"](...args),
			startWorkstationProcessTool: (...args) =>
				parent["startWorkstationProcessTool"](...args),
			readWorkstationJobTool: (...args) =>
				parent["readWorkstationJobTool"](...args),
			waitWorkstationJobTool: (...args) =>
				parent["waitWorkstationJobTool"](...args),
			cancelWorkstationJobTool: (...args) =>
				parent["cancelWorkstationJobTool"](...args),
			armComputerExecutionWake: (...args) =>
				parent["armComputerExecutionWake"](...args),
			assertChatTurnActive: (...args) => parent.assertChatTurnActive(...args),
			get schedule() {
				return parent.schedule.bind(parent);
			},
			get subAgent() {
				return parent.subAgent.bind(parent);
			},
			rearmComputerExecutionWake: (...args) =>
				parent["rearmComputerExecutionWake"](...args),
			dispatchComputerExecutionWake: (...args) =>
				parent["dispatchComputerExecutionWake"](...args),
			acceptRuntimeTurn: (...args) => parent["acceptRuntimeTurn"](...args),
			recordWorkflowDispatch: (...args) =>
				parent["recordWorkflowDispatch"](...args),
			dispatchAdmittedChatWorkflow: (...args) =>
				parent["dispatchAdmittedChatWorkflow"](...args),
			get name() {
				return parent.name;
			},
			clearWorkflowDispatch: (...args) =>
				parent["clearWorkflowDispatch"](...args),
			workspaceAiTools: (...args) => parent["workspaceAiTools"](...args),
			computerEnvironment: (...args) => parent["computerEnvironment"](...args),
		};
	},
	channelsHost(parent: AgentTediDO): RuntimeChannelsHost {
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
			effectiveStepCeiling: (...args) =>
				parent["effectiveStepCeiling"](...args),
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
	},
	repositoryHost(parent: AgentTediDO): RuntimeRepositoryHost {
		return {
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			get state() {
				return parent.state;
			},
			get env() {
				return parent["env"];
			},
			get activeTurnBinding() {
				return parent["activeTurnBinding"];
			},
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			assertChatTurnActive: (...args) => parent.assertChatTurnActive(...args),
			get dailyLogWriteLock() {
				return parent["dailyLogWriteLock"];
			},
			set dailyLogWriteLock(value) {
				parent["dailyLogWriteLock"] = value;
			},
			listArtifactFilesTool: (...args) =>
				parent["listArtifactFilesTool"](...args),
			readArtifactFileTool: (...args) =>
				parent["readArtifactFileTool"](...args),
			writeArtifactFileTool: (...args) =>
				parent["writeArtifactFileTool"](...args),
			workspaceSnapshotTool: (...args) =>
				parent["workspaceSnapshotTool"](...args),
			repoLoadTool: (...args) => parent["repoLoadTool"](...args),
			runRepoCommitGate: (...args) => parent["runRepoCommitGate"](...args),
			get ctx() {
				return parent["ctx"];
			},
			getSqlRunner: (...args) => parent["getSqlRunner"](...args),
			drainPendingRepoCommits: (...args) =>
				parent["drainPendingRepoCommits"](...args),
			recordRepoCommitDrainedEvent: (...args) =>
				parent["recordRepoCommitDrainedEvent"](...args),
			resolveIdentityFromD1: (...args) =>
				parent["resolveIdentityFromD1"](...args),
		};
	},
	facetTurnsHost(parent: AgentTediDO): RuntimeFacetTurnsHost {
		return {
			get env() {
				return parent["env"];
			},
			get facetRegistryRebuildWaitMs() {
				return parent["facetRegistryRebuildWaitMs"];
			},
			get state() {
				return parent.state;
			},
			acceptRuntimeTurn: (...args) => parent["acceptRuntimeTurn"](...args),
			get subAgent() {
				return parent.subAgent.bind(parent);
			},
			tediAigMetadata: (...args) => parent["tediAigMetadata"](...args),
			observerBeforeDispatch: (...args) =>
				parent["observerBeforeDispatch"](...args),
			get sessionHarness() {
				return parent["sessionHarness"];
			},
			emitFacetTurnDatapoint: (...args) =>
				parent["emitFacetTurnDatapoint"](...args),
			modelOverrideForTurn: (...args) =>
				parent["modelOverrideForTurn"](...args),
			assertChatTurnActive: (...args) => parent.assertChatTurnActive(...args),
			get facetDispatchJournal() {
				return parent["facetDispatchJournal"];
			},
			get ctx() {
				return parent["ctx"];
			},
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			readWorkstationJobTool: (...args) =>
				parent["readWorkstationJobTool"](...args),
			bufferFacetToolCall: (...args) => parent["bufferFacetToolCall"](...args),
			get activeFacetTurnTools() {
				return parent["activeFacetTurnTools"];
			},
			get activeTurnAborts() {
				return parent["activeTurnAborts"];
			},
			get activeFacetTurnAuthorities() {
				return parent["activeFacetTurnAuthorities"];
			},
			get eventOutbox() {
				return parent["eventOutbox"];
			},
			get activeFacetTurnConversations() {
				return parent["activeFacetTurnConversations"];
			},
			get activeEmailReplyRecipients() {
				return parent["activeEmailReplyRecipients"];
			},
			get nativeToolLedger() {
				return parent["nativeToolLedger"];
			},
			completeFacetToolCall: (...args) =>
				parent["completeFacetToolCall"](...args),
			cronAiTool: (...args) => parent["cronAiTool"](...args),
			get publishRuntimeObservation() {
				return parent["publishRuntimeObservation"];
			},
			computerWorkspace: (...args) => parent["computerWorkspace"](...args),
			getMcpRuntime: (...args) => parent["getMcpRuntime"](...args),
			workspaceAiTools: (...args) => parent["workspaceAiTools"](...args),
			browserAiTools: (...args) => parent["browserAiTools"](...args),
			skillReadTool: (...args) => parent["skillReadTool"](...args),
			durableCodemodeAiTools: (...args) =>
				parent["durableCodemodeAiTools"](...args),
			workstationAiTool: (...args) => parent["workstationAiTool"](...args),
			objectStoreAiTools: (...args) => parent["objectStoreAiTools"](...args),
			r2SqlAiTool: (...args) => parent["r2SqlAiTool"](...args),
			cognitiveAddenda: (...args) => parent["cognitiveAddenda"](...args),
			modelOverrideForSurface: (...args) =>
				parent["modelOverrideForSurface"](...args),
			observerDeploymentForTurn: (...args) =>
				parent["observerDeploymentForTurn"](...args),
			get runtimeConfigCache() {
				return parent["runtimeConfigCache"];
			},
			hydrateFirstFacetTurnText: (...args) =>
				parent["hydrateFirstFacetTurnText"](...args),
			get actionReceiptJournal() {
				return parent["actionReceiptJournal"];
			},
			prepareNativeConversationImages: (...args) =>
				parent["prepareNativeConversationImages"](...args),
			get sessionRepo() {
				return parent["sessionRepo"];
			},
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			logDanglingTurnIfAny: (...args) =>
				parent["logDanglingTurnIfAny"](...args),
			imageCleanupJournal: (...args) => parent["imageCleanupJournal"](...args),
			isWorkflowRunCanceled: (...args) =>
				parent["isWorkflowRunCanceled"](...args),
			resolveAttachmentTurn: (...args) =>
				parent["resolveAttachmentTurn"](...args),
			attachmentImageFacts: () =>
				loadAttachmentImageFacts(parent["env"], parent.state.orgId!),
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
			dispatchTurnMemoryEffects: (...args) =>
				parent["dispatchTurnMemoryEffects"](...args),
			queue: (...args) => parent["queue"](...args),
			enqueueCompaction: (...args) => parent["enqueueCompaction"](...args),
			get facetWorkflowTurns() {
				return parent["facetWorkflowTurns"];
			},
			get facetTurnAdmission() {
				return parent["facetTurnAdmission"];
			},
			keepAliveWhile: (...args) => parent["keepAliveWhile"](...args),
			armDelegatedWorkLeaseRenewal: (...args) =>
				parent["armDelegatedWorkLeaseRenewal"](...args),
			facetComputerReadDeps: (...args) =>
				parent["facetComputerReadDeps"](...args),
			commitFacetWorkflowSegment: (...args) =>
				parent["commitFacetWorkflowSegment"](...args),
			runFacetWorkflowTurnImpl: (...args) =>
				parent["runFacetWorkflowTurnImpl"](...args),
			scheduleEvery: (...args) => parent.scheduleEvery(...args),
			recordWorkflowCancellation: (...args) =>
				parent["recordWorkflowCancellation"](...args),
			cancelSchedule: (...args) => parent.cancelSchedule(...args),
			computerEnvironment: (...args) => parent["computerEnvironment"](...args),
			get stepEventSequence() {
				return parent["stepEventSequence"];
			},
			commitAssistantTurn: (...args) => parent.commitAssistantTurn(...args),
			ensureModelPolicy: (...args) => parent["ensureModelPolicy"](...args),
			runJudgeFacetTurn: (...args) => parent["runJudgeFacetTurn"](...args),
			runSynthesisFacetTurn: (...args) =>
				parent["runSynthesisFacetTurn"](...args),
			prepareMcpFacetTurn: (...args) => parent["prepareMcpFacetTurn"](...args),
			get activeTurnBinding() {
				return parent["activeTurnBinding"];
			},
			set activeTurnBinding(value) {
				parent["activeTurnBinding"] = value;
			},
			runConversationFacetTurn: (...args) =>
				parent["runConversationFacetTurn"](...args),
			effectiveStepCeiling: (...args) =>
				parent["effectiveStepCeiling"](...args),
			get mcpRuntime() {
				return parent["mcpRuntime"];
			},
			clearActiveTurn: (...args) => parent["clearActiveTurn"](...args),
			runHadFacetToolError: (...args) =>
				parent["runHadFacetToolError"](...args),
			peekPendingToolSteps: (...args) =>
				parent["peekPendingToolSteps"](...args),
			commitAssistantTurnImpl: (...args) =>
				parent["commitAssistantTurnImpl"](...args),
			broadcast: (...args) => parent.broadcast(...args),
			toolCallRefsForRun: (...args) => parent["toolCallRefsForRun"](...args),
			toolExecutionEvidenceForRun: (...args) =>
				parent["toolExecutionEvidenceForRun"](...args),
			onLedgerMirror: (...args) => parent.onLedgerMirror(...args),
			runtimeAdmission: (...args) => parent["runtimeAdmission"](...args),
		};
	},
	traceHost(parent: AgentTediDO): RuntimeTraceHost {
		return {
			get state() {
				return parent.state;
			},
			setState: (...args) => parent["setState"](...args),
			peekPendingToolSteps: (...args) =>
				parent["peekPendingToolSteps"](...args),
			bufferToolStep: (...args) => parent["bufferToolStep"](...args),
			ensureBrainDigestLoaded: (...args) =>
				parent["ensureBrainDigestLoaded"](...args),
			get brainDigest() {
				return parent["brainDigest"];
			},
			set brainDigest(value) {
				parent["brainDigest"] = value;
			},
			getMcpRuntime: (...args) => parent["getMcpRuntime"](...args),
			get compiledDirectives() {
				return parent["compiledDirectives"];
			},
			set compiledDirectives(value) {
				parent["compiledDirectives"] = value;
			},
			get env() {
				return parent["env"];
			},
			auditLoopPolicy: (...args) => parent["auditLoopPolicy"](...args),
			ensureActiveHarnessVersion: (...args) =>
				parent["ensureActiveHarnessVersion"](...args),
			getPendingTraceIds: (...args) => parent["getPendingTraceIds"](...args),
			buildMemoryHitsForBundle: (...args) =>
				parent["buildMemoryHitsForBundle"](...args),
			buildSkillHitsForBundle: (...args) =>
				parent["buildSkillHitsForBundle"](...args),
			takePendingToolSteps: (...args) =>
				parent["takePendingToolSteps"](...args),
			peekToolResultCount: (...args) => parent["peekToolResultCount"](...args),
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			MAX_PENDING_TRACE_IDS,
		};
	},
	workflowHost(parent: AgentTediDO): RuntimeWorkflowHost {
		return {
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			suppressCronAfterBudgetFailure: (...args) =>
				parent["suppressCronAfterBudgetFailure"](...args),
			settleWorkflowFailure: (...args) =>
				parent["settleWorkflowFailure"](...args),
			settleWorkflowSuccess: (...args) =>
				parent["settleWorkflowSuccess"](...args),
			get ctx() {
				return parent["ctx"];
			},
			reconcileChatWorkflowTerminal: (...args) =>
				parent.reconcileChatWorkflowTerminal(...args),
			broadcast: (...args) => parent.broadcast(...args),
			broadcastWorkflowFailure: (...args) =>
				parent["broadcastWorkflowFailure"](...args),
			mirrorWorkflowFailure: (...args) =>
				parent["mirrorWorkflowFailure"](...args),
			clearFanoutSlot: (...args) => parent["clearFanoutSlot"](...args),
			stampCronExecution: (...args) => parent["stampCronExecution"](...args),
			clearWorkflowDispatch: (...args) =>
				parent["clearWorkflowDispatch"](...args),
			get workflowTerminalReconciliations() {
				return parent["workflowTerminalReconciliations"];
			},
			set workflowTerminalReconciliations(value) {
				parent["workflowTerminalReconciliations"] = value;
			},
			reconcileChatWorkflowTerminalInner: (...args) =>
				parent["reconcileChatWorkflowTerminalInner"](...args),
			getWorkflowStatus: (...args) => parent.getWorkflowStatus(...args),
			onWorkflowComplete: (...args) => parent.onWorkflowComplete(...args),
			redriveTransientWorkflow: (...args) =>
				parent["redriveTransientWorkflow"](...args),
			recordWorkflowRetryOwnership: (...args) =>
				parent["recordWorkflowRetryOwnership"](...args),
			schedule: (...args) => parent.schedule(...args),
			assertChatTurnActive: (...args) => parent.assertChatTurnActive(...args),
			restartWorkflow: (...args) => parent.restartWorkflow(...args),
			isWorkflowRunCanceled: (...args) =>
				parent["isWorkflowRunCanceled"](...args),
			computerEnvironment: (...args) => parent["computerEnvironment"](...args),
			cancelWorkstationJobTool: (...args) =>
				parent["cancelWorkstationJobTool"](...args),
			computerWorkspace: (...args) => parent["computerWorkspace"](...args),
			get computerCodeRouting() {
				return parent["computerCodeRouting"];
			},
			getDurableCodemodeRuntime: (...args) =>
				parent["getDurableCodemodeRuntime"](...args),
			cleanupChatWorkflowImages: (...args) =>
				parent.cleanupChatWorkflowImages(...args),
			get workflowImageCleanup() {
				return parent["workflowImageCleanup"];
			},
			set workflowImageCleanup(value) {
				parent["workflowImageCleanup"] = value;
			},
			runtimeAdmission: (...args) => parent["runtimeAdmission"](...args),
			get state() {
				return parent.state;
			},
			completeRuntimeTurn: (...args) => parent["completeRuntimeTurn"](...args),
			get env() {
				return parent["env"];
			},
			enrollFacetDispatchRun: (...args) =>
				parent.enrollFacetDispatchRun(...args),
			imageCleanupJournal: (...args) => parent["imageCleanupJournal"](...args),
			getMaxConcurrentWorkItems: (...args) =>
				parent["getMaxConcurrentWorkItems"](...args),
			get liveWorkItemSlots() {
				return parent["liveWorkItemSlots"];
			},
			acceptRuntimeTurn: (...args) => parent["acceptRuntimeTurn"](...args),
			recordWorkflowDispatch: (...args) =>
				parent["recordWorkflowDispatch"](...args),
			dispatchAdmittedChatWorkflow: (...args) =>
				parent["dispatchAdmittedChatWorkflow"](...args),
			get name() {
				return parent.name;
			},
			get sessionHarness() {
				return parent["sessionHarness"];
			},
			mirrorFailedTurn: (...args) => parent["mirrorFailedTurn"](...args),
			workflowEvent,
			unknownRecord,
			identityValue,
		};
	},
	memoryHost(parent: AgentTediDO): RuntimeMemoryHost {
		return {
			get directivesLoaded() {
				return parent["directivesLoaded"];
			},
			set directivesLoaded(value) {
				parent["directivesLoaded"] = value;
			},
			get compiledDirectives() {
				return parent["compiledDirectives"];
			},
			set compiledDirectives(value) {
				parent["compiledDirectives"] = value;
			},
			getDirectiveStore: (...args) => parent["getDirectiveStore"](...args),
			get brainDigestLoaded() {
				return parent["brainDigestLoaded"];
			},
			set brainDigestLoaded(value) {
				parent["brainDigestLoaded"] = value;
			},
			get brainDigest() {
				return parent["brainDigest"];
			},
			set brainDigest(value) {
				parent["brainDigest"] = value;
			},
			getBrainDigestStore: (...args) => parent["getBrainDigestStore"](...args),
			get skillGuidanceStore() {
				return parent["skillGuidanceStore"];
			},
			set skillGuidanceStore(value) {
				parent["skillGuidanceStore"] = value;
			},
			getSqlRunner: (...args) => parent["getSqlRunner"](...args),
			get skillGuidanceLoaded() {
				return parent["skillGuidanceLoaded"];
			},
			set skillGuidanceLoaded(value) {
				parent["skillGuidanceLoaded"] = value;
			},
			getSkillGuidanceStore: (...args) =>
				parent["getSkillGuidanceStore"](...args),
			get skillGuidanceText() {
				return parent["skillGuidanceText"];
			},
			set skillGuidanceText(value) {
				parent["skillGuidanceText"] = value;
			},
			ensureSkillGuidanceLoaded: (...args) =>
				parent["ensureSkillGuidanceLoaded"](...args),
			get skillGuidanceGate() {
				return parent["skillGuidanceGate"];
			},
			set skillGuidanceGate(value) {
				parent["skillGuidanceGate"] = value;
			},
			buildAndCacheSkillGuidance: (...args) =>
				parent["buildAndCacheSkillGuidance"](...args),
			get ctx() {
				return parent["ctx"];
			},
			get retrievalCorpusStore() {
				return parent["retrievalCorpusStore"];
			},
			set retrievalCorpusStore(value) {
				parent["retrievalCorpusStore"] = value;
			},
			get retrievalCorpusLoaded() {
				return parent["retrievalCorpusLoaded"];
			},
			set retrievalCorpusLoaded(value) {
				parent["retrievalCorpusLoaded"] = value;
			},
			getRetrievalCorpusStore: (...args) =>
				parent["getRetrievalCorpusStore"](...args),
			get retrievalCorpus() {
				return parent["retrievalCorpus"];
			},
			set retrievalCorpus(value) {
				parent["retrievalCorpus"] = value;
			},
			get env() {
				return parent["env"];
			},
			ensureRetrievalCorpusLoaded: (...args) =>
				parent["ensureRetrievalCorpusLoaded"](...args),
			get retrievalCorpusWarmAttempted() {
				return parent["retrievalCorpusWarmAttempted"];
			},
			set retrievalCorpusWarmAttempted(value) {
				parent["retrievalCorpusWarmAttempted"] = value;
			},
			resolveTurnTelemetry: (...args) =>
				parent["resolveTurnTelemetry"](...args),
			get activeTurnBinding() {
				return parent["activeTurnBinding"];
			},
			set activeTurnBinding(value) {
				parent["activeTurnBinding"] = value;
			},
			get eventOutbox() {
				return parent["eventOutbox"];
			},
			recordSkillRetrieval: (...args) =>
				parent["recordSkillRetrieval"](...args),
			get skillRetrievalEventSequence() {
				return parent["skillRetrievalEventSequence"];
			},
			set skillRetrievalEventSequence(value) {
				parent["skillRetrievalEventSequence"] = value;
			},
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			runtimeAdmission: (...args) => parent["runtimeAdmission"](...args),
			cacheRetrievalCorpus: (...args) =>
				parent["cacheRetrievalCorpus"](...args),
			get state() {
				return parent.state;
			},
			get name() {
				return parent.name;
			},
			get selfPath() {
				return parent.selfPath;
			},
			modelOverrideForSurface: (...args) =>
				parent["modelOverrideForSurface"](...args),
			observerDeploymentForTurn: (...args) =>
				parent["observerDeploymentForTurn"](...args),
			get runtimeConfigCache() {
				return parent["runtimeConfigCache"];
			},
			set runtimeConfigCache(value) {
				parent["runtimeConfigCache"] = value;
			},
			observerBeforeDispatch: (...args) =>
				parent["observerBeforeDispatch"](...args),
			tediAigMetadata: (...args) => parent["tediAigMetadata"](...args),
			ensureDirectivesLoaded: (...args) =>
				parent["ensureDirectivesLoaded"](...args),
			recordDirectiveUsage: (...args) =>
				parent["recordDirectiveUsage"](...args),
			get lastInjectedDirectives() {
				return parent["lastInjectedDirectives"];
			},
			set lastInjectedDirectives(value) {
				parent["lastInjectedDirectives"] = value;
			},
			ensureBrainDigestLoaded: (...args) =>
				parent["ensureBrainDigestLoaded"](...args),
			messagesForSession: (...args) => parent["messagesForSession"](...args),
			directivesPromptAddendum: (...args) =>
				parent["directivesPromptAddendum"](...args),
			brainDigestAddendum: (...args) => parent["brainDigestAddendum"](...args),
			skillGuidanceAddendum: (...args) =>
				parent["skillGuidanceAddendum"](...args),
			retrievedSkillsAddendum: (...args) =>
				parent["retrievedSkillsAddendum"](...args),
			get directiveEventSequence() {
				return parent["directiveEventSequence"];
			},
			set directiveEventSequence(value) {
				parent["directiveEventSequence"] = value;
			},
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			admittedEffectPort: (...args) => parent["admittedEffectPort"](...args),
			getObserverLlmClient: (...args) =>
				parent["getObserverLlmClient"](...args),
			toolCallRefsForRun: (...args) => parent["toolCallRefsForRun"](...args),
			toolExecutionEvidenceForRun: (...args) =>
				parent["toolExecutionEvidenceForRun"](...args),
			enqueueDailyLogPair: (...args) => parent["enqueueDailyLogPair"](...args),
			acceptRuntimeTurn: (...args) => parent["acceptRuntimeTurn"](...args),
			onBridgeTurn: (...args) => parent.onBridgeTurn(...args),
			queue: (...args) => parent["queue"](...args),
			setState: (...args) => parent["setState"](...args),
			assertChatTurnActive: (...args) => parent.assertChatTurnActive(...args),
			get dailyLogWriteLock() {
				return parent["dailyLogWriteLock"];
			},
			set dailyLogWriteLock(value) {
				parent["dailyLogWriteLock"] = value;
			},
			ensureModelPolicy: (...args) => parent["ensureModelPolicy"](...args),
			getDedupStore: (...args) => parent["getDedupStore"](...args),
			getRationaleStore: (...args) => parent["getRationaleStore"](...args),
			getCrystallizationStore: (...args) =>
				parent["getCrystallizationStore"](...args),
			getWorkItemPromotionStore: (...args) =>
				parent["getWorkItemPromotionStore"](...args),
			recordPendingTraceIds: (...args) =>
				parent["recordPendingTraceIds"](...args),
			scoreTurn: (...args) => parent["scoreTurn"](...args),
			emitTraceBundleForRun: (...args) =>
				parent["emitTraceBundleForRun"](...args),
			completeRuntimeTurn: (...args) => parent["completeRuntimeTurn"](...args),
			runBridgeTurnInner: (...args) => parent["runBridgeTurnInner"](...args),
			runCompaction: (...args) => parent["runCompaction"](...args),
			get sessionRepo() {
				return parent["sessionRepo"];
			},
			runtimeReceiptHash: (...args) => parent["runtimeReceiptHash"](...args),
			prepareCompaction: (...args) => parent["prepareCompaction"](...args),
			summarizeAdmittedCompaction: (...args) =>
				parent["summarizeAdmittedCompaction"](...args),
		};
	},
	cronHost(parent: AgentTediDO): RuntimeCronHost {
		return {
			get cronReconcileDone() {
				return parent["cronReconcileDone"];
			},
			set cronReconcileDone(value) {
				parent["cronReconcileDone"] = value;
			},
			get state() {
				return parent.state;
			},
			reconcilePolicyPackCrons: (...args) =>
				parent["reconcilePolicyPackCrons"](...args),
			get env() {
				return parent["env"];
			},
			get cronReconcileQueue() {
				return parent["cronReconcileQueue"];
			},
			set cronReconcileQueue(value) {
				parent["cronReconcileQueue"] = value;
			},
			reconcilePolicyPackCronsNow: (...args) =>
				parent["reconcilePolicyPackCronsNow"](...args),
			loadPolicyPackCronTemplates: (...args) =>
				parent["loadPolicyPackCronTemplates"](...args),
			listSchedules: (...args) => parent.listSchedules(...args),
			cancelSchedule: (...args) => parent.cancelSchedule(...args),
			schedule: (...args) => parent.schedule(...args),
			cronProtectionError: (...args) => parent["cronProtectionError"](...args),
			scheduleEvery: (...args) => parent.scheduleEvery(...args),
			getScheduleById: (...args) => parent.getScheduleById(...args),
			onCronFire: (...args) => parent.onCronFire(...args),
			get name() {
				return parent.name;
			},
			get ctx() {
				return parent["ctx"];
			},
			durableObjectReference: (...args) =>
				parent["durableObjectReference"](...args),
			isOrphanedIsolateForCron: (...args) =>
				parent["isOrphanedIsolateForCron"](...args),
			confirmLegacyOrphanScheduleRemoval: (...args) =>
				parent["confirmLegacyOrphanScheduleRemoval"](...args),
			cleanupOrphanSchedules: (...args) =>
				parent.cleanupOrphanSchedules(...args),
			ensureIdentity: (...args) => parent["ensureIdentity"](...args),
			acceptRuntimeTurn: (...args) => parent["acceptRuntimeTurn"](...args),
			cronBudgetSuppression: (...args) =>
				parent["cronBudgetSuppression"](...args),
			stampCronExecution: (...args) => parent["stampCronExecution"](...args),
			subAgent: (...args) => parent.subAgent(...args),
			recordWorkflowDispatch: (...args) =>
				parent["recordWorkflowDispatch"](...args),
			dispatchAdmittedChatWorkflow: (...args) =>
				parent["dispatchAdmittedChatWorkflow"](...args),
			clearWorkflowDispatch: (...args) =>
				parent["clearWorkflowDispatch"](...args),
			getPlatformClient: (...args) => parent["getPlatformClient"](...args),
			identityValue,
		};
	},
	requestHost(parent: AgentTediDO): RuntimeRequestHost {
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
			repoCommitStatusTool: (...args) =>
				parent["repoCommitStatusTool"](...args),
			listArtifactFilesTool: (...args) =>
				parent["listArtifactFilesTool"](...args),
			readArtifactFileTool: (...args) =>
				parent["readArtifactFileTool"](...args),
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
			dequeueAllByCallback: (...args) =>
				parent["dequeueAllByCallback"](...args),
			dequeueAll: (...args) => parent["dequeueAll"](...args),
			TELEGRAM_WEBHOOK_PATH,
			unknownRecord,
			identityValue,
		};
	},
};

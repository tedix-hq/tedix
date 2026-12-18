import { loadAttachmentImageFacts } from "./attachment-image-route";
import { type RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { type RuntimeParentTurnsHost } from "./runtime-parent-turns";
import type { AgentTediDO } from "./do";

// Each adapter exposes only the operations in its host contract. Indexed access
// keeps internal fields private on the DO while preserving live reads and writes.

export function parentTurnsHost(parent: AgentTediDO): RuntimeParentTurnsHost {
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
		get mcpRuntimeInit() {
			return parent["mcpRuntimeInit"];
		},
		set mcpRuntimeInit(value) {
			parent["mcpRuntimeInit"] = value;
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
		onRefreshSkillGuidance: (...args) => parent.onRefreshSkillGuidance(...args),
		runtimeReceiptHash: (...args) => parent["runtimeReceiptHash"](...args),
		completeRuntimeTurn: (...args) => parent["completeRuntimeTurn"](...args),
		get runWorkflow() {
			return parent.runWorkflow.bind(parent);
		},
		get selfPath() {
			return parent.selfPath;
		},
		getPlatformClient: (...args) => parent["getPlatformClient"](...args),
		effectiveStepCeiling: (...args) => parent["effectiveStepCeiling"](...args),
		isEphemeralConversation: (...args) =>
			parent["isEphemeralConversation"](...args),
		resolveTurnTelemetry: (...args) => parent["resolveTurnTelemetry"](...args),
		get stepEventSequence() {
			return parent["stepEventSequence"];
		},
		bufferToolStep: (...args) => parent["bufferToolStep"](...args),
		get eventOutbox() {
			return parent["eventOutbox"];
		},
		recordStepEvent: (...args) => parent["recordStepEvent"](...args),
		peekTotalTokens: (...args) => parent["peekTotalTokens"](...args),
		peekPendingToolSteps: (...args) => parent["peekPendingToolSteps"](...args),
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
}

export function facetTurnsHost(parent: AgentTediDO): RuntimeFacetTurnsHost {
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
		modelOverrideForTurn: (...args) => parent["modelOverrideForTurn"](...args),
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
		get actionReceiptJournal() {
			return parent["actionReceiptJournal"];
		},
		prepareNativeConversationImages: (...args) =>
			parent["prepareNativeConversationImages"](...args),
		get sessionRepo() {
			return parent["sessionRepo"];
		},
		ensureIdentity: (...args) => parent["ensureIdentity"](...args),
		logDanglingTurnIfAny: (...args) => parent["logDanglingTurnIfAny"](...args),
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
		effectiveStepCeiling: (...args) => parent["effectiveStepCeiling"](...args),
		get mcpRuntime() {
			return parent["mcpRuntime"];
		},
		clearActiveTurn: (...args) => parent["clearActiveTurn"](...args),
		runHadFacetToolError: (...args) => parent["runHadFacetToolError"](...args),
		peekPendingToolSteps: (...args) => parent["peekPendingToolSteps"](...args),
		commitAssistantTurnImpl: (...args) =>
			parent["commitAssistantTurnImpl"](...args),
		broadcast: (...args) => parent.broadcast(...args),
		toolCallRefsForRun: (...args) => parent["toolCallRefsForRun"](...args),
		toolExecutionEvidenceForRun: (...args) =>
			parent["toolExecutionEvidenceForRun"](...args),
		onLedgerMirror: (...args) => parent.onLedgerMirror(...args),
		runtimeAdmission: (...args) => parent["runtimeAdmission"](...args),
	};
}

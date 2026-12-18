import { type RuntimeMemoryHost } from "./runtime-memory";
import { MAX_PENDING_TRACE_IDS } from "./runtime-state";
import type { RuntimeTraceHost } from "./runtime-trace-host";
import type { AgentTediDO } from "./do";

// Each adapter exposes only the operations in its host contract. Indexed access
// keeps internal fields private on the DO while preserving live reads and writes.

export function memoryHost(parent: AgentTediDO): RuntimeMemoryHost {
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
		resolveTurnTelemetry: (...args) => parent["resolveTurnTelemetry"](...args),
		get activeTurnBinding() {
			return parent["activeTurnBinding"];
		},
		set activeTurnBinding(value) {
			parent["activeTurnBinding"] = value;
		},
		get eventOutbox() {
			return parent["eventOutbox"];
		},
		recordSkillRetrieval: (...args) => parent["recordSkillRetrieval"](...args),
		get skillRetrievalEventSequence() {
			return parent["skillRetrievalEventSequence"];
		},
		set skillRetrievalEventSequence(value) {
			parent["skillRetrievalEventSequence"] = value;
		},
		getPlatformClient: (...args) => parent["getPlatformClient"](...args),
		runtimeAdmission: (...args) => parent["runtimeAdmission"](...args),
		cacheRetrievalCorpus: (...args) => parent["cacheRetrievalCorpus"](...args),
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
		recordDirectiveUsage: (...args) => parent["recordDirectiveUsage"](...args),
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
		getObserverLlmClient: (...args) => parent["getObserverLlmClient"](...args),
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
}

export function traceHost(parent: AgentTediDO): RuntimeTraceHost {
	return {
		get state() {
			return parent.state;
		},
		setState: (...args) => parent["setState"](...args),
		peekPendingToolSteps: (...args) => parent["peekPendingToolSteps"](...args),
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
		takePendingToolSteps: (...args) => parent["takePendingToolSteps"](...args),
		peekToolResultCount: (...args) => parent["peekToolResultCount"](...args),
		ensureIdentity: (...args) => parent["ensureIdentity"](...args),
		getPlatformClient: (...args) => parent["getPlatformClient"](...args),
		MAX_PENDING_TRACE_IDS,
	};
}

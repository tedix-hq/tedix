import { type RuntimeCronHost } from "./runtime-cron";
import { identityValue, unknownRecord } from "./facet-turn-context";
import { workflowEvent } from "./runtime-facet-turns";
import { type RuntimeWorkflowHost } from "./runtime-workflow-host";
import type { AgentTediDO } from "./do";

// Each adapter exposes only the operations in its host contract. Indexed access
// keeps internal fields private on the DO while preserving live reads and writes.

export function workflowHost(parent: AgentTediDO): RuntimeWorkflowHost {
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
		enrollFacetDispatchRun: (...args) => parent.enrollFacetDispatchRun(...args),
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
}

export function cronHost(parent: AgentTediDO): RuntimeCronHost {
	return {
		get cronReconcileDone() {
			return parent["cronReconcileDone"];
		},
		set cronReconcileDone(value) {
			parent["cronReconcileDone"] = value;
		},
		get cronReconcileRetryAt() {
			return parent["cronReconcileRetryAt"];
		},
		set cronReconcileRetryAt(value) {
			parent["cronReconcileRetryAt"] = value;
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
		cleanupOrphanSchedules: (...args) => parent.cleanupOrphanSchedules(...args),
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
}

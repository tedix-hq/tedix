import { type RuntimeRepositoryHost } from "./runtime-repository";
import { type RuntimeToolAuthorityHost } from "./runtime-tool-authority";
import type { RuntimeWorkstationHost } from "./runtime-workstation-host";
import type { AgentTediDO } from "./do";

// Each adapter exposes only the operations in its host contract. Indexed access
// keeps internal fields private on the DO while preserving live reads and writes.

export function toolAuthorityHost(
	parent: AgentTediDO,
): RuntimeToolAuthorityHost {
	return {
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
		resolveTurnTelemetry: (...args) => parent["resolveTurnTelemetry"](...args),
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
}

export function workstationHost(parent: AgentTediDO): RuntimeWorkstationHost {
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
}

export function repositoryHost(parent: AgentTediDO): RuntimeRepositoryHost {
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
		readArtifactFileTool: (...args) => parent["readArtifactFileTool"](...args),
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
}

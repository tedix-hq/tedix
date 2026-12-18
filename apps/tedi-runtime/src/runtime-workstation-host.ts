import type { Agent, FiberInspection, StartFiberResult } from "agents";
import type { ToolSet } from "ai";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { ChatTurnParams } from "./chat-turn-input";
import type { ComputerEnvironmentController } from "./computer-environment";
import type { ComputerEnvironment } from "./computer-environment-types";
import type { ComputerExecutionWakeRecord } from "./computer-execution-wake";
import type {
	ComputerWorkspaceScope,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import type { ActiveTurnBinding, State } from "./runtime-state";
import type {
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
	WorkstationReleaseInput,
	WorkstationRequestInput,
	WorkstationStatusInput,
} from "./workstation-inputs";
import type { WorkstationProvisioningCheckpoint } from "./workstation-provisioning";
import type { WorkstationTurnContext } from "./workstation-turn-context";

type RuntimeAgent = Agent<Cloudflare.Env, State>;

export interface RuntimeWorkstationLeaseHost {
	owner: object;
	ensureIdentity(): Promise<void>;
	state: Pick<State, "tediId" | "orgId" | "slug">;
	env: Cloudflare.Env;
	resolveWorkstationTurnBinding(
		turnContext?:
			| (WorkstationTurnContext & { platform?: HttpPlatformClient })
			| null,
	): Promise<ActiveTurnBinding | null>;
	inspectFiberByKey: RuntimeAgent["inspectFiberByKey"];
	listFibers: RuntimeAgent["listFibers"];
	startFiber: RuntimeAgent["startFiber"];
	readLatestWorkstationProvisioningFiber(
		leaseId: string,
	): Promise<FiberInspection | null>;
	startWorkstationProvisioningFiber(
		input: WorkstationStatusInput | WorkstationProvisioningCheckpoint,
		previous: FiberInspection | null,
		refreshKey?: string,
	): Promise<StartFiberResult>;
	reconcileWorkstationUntilSettled(
		input: WorkstationStatusInput | WorkstationProvisioningCheckpoint,
		options: {
			checkpoint: (value: WorkstationProvisioningCheckpoint) => void;
			signal?: AbortSignal;
		},
	): Promise<WorkstationProvisioningCheckpoint>;
}

export interface RuntimeWorkstationHost extends RuntimeWorkstationLeaseHost {
	activeTurnBinding: ActiveTurnBinding | null;
	getPlatformClient(): Promise<HttpPlatformClient | null>;
	recordPendingTraceIds(
		runId: string,
		rationaleRecordIds: string[],
		artifactIds: string[],
	): void;
	recordWorkstationProcessArtifactRows(
		input: WorkstationProcessStatusInput | WorkstationProcessCancelInput,
		result: unknown,
		binding: ActiveTurnBinding | null,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	requestWorkstationTool(
		input: WorkstationRequestInput,
		turnContext?: WorkstationTurnContext | null,
		confirmed?: (receipt: unknown) => Promise<void>,
	): Promise<unknown>;
	releaseWorkstationTool(
		input: WorkstationReleaseInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	readWorkstationStatusTool(
		input: WorkstationStatusInput,
		turnContext?: WorkstationTurnContext | null,
		timeoutMs?: number,
		refreshId?: string,
	): Promise<unknown>;
	startWorkstationProcessTool(
		input: WorkstationProcessStartInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	readWorkstationProcessTool(
		input: WorkstationProcessStatusInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	cancelWorkstationProcessTool(
		input: WorkstationProcessCancelInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	readWorkstationJobTool(
		input: Omit<WorkstationProcessStatusInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	waitWorkstationJobTool(
		input: Omit<WorkstationProcessWaitInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	cancelWorkstationJobTool(
		input: Omit<WorkstationProcessCancelInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	computerWorkspace(scope: ComputerWorkspaceScope): ScopedComputerWorkspace;
	computerEnvironment(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ComputerEnvironmentController;
	workspaceAiTools(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ToolSet;
	ctx: RuntimeAgent["ctx"];
	name: RuntimeAgent["name"];
	schedule(
		delaySeconds: number,
		callback: "onComputerExecutionWake",
		payload: { executionId: string },
		options?: Parameters<RuntimeAgent["schedule"]>[3],
	): Promise<unknown>;
	subAgent: RuntimeAgent["subAgent"];
	armComputerExecutionWake(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
		execution: {
			command: string;
			environment: ComputerEnvironment;
			executionId: string;
		},
		scheduleNotification?: boolean,
	): Promise<void>;
	rearmComputerExecutionWake(
		key: string,
		record: ComputerExecutionWakeRecord,
		attempt: number,
	): Promise<void>;
	dispatchComputerExecutionWake(
		record: ComputerExecutionWakeRecord,
		userText: string,
	): Promise<void>;
	assertChatTurnActive(runId: string): Promise<void>;
	acceptRuntimeTurn(
		runId: string,
		sessionKey: string,
		input: unknown,
	): Promise<void>;
	recordWorkflowDispatch(
		workflowInstanceId: string,
		context: Pick<
			ChatTurnParams,
			"runId" | "sessionKey" | "userText" | "userTs" | "workItemId"
		>,
	): Promise<boolean>;
	dispatchAdmittedChatWorkflow(
		binding: "CHAT_TURN_WORKFLOW",
		params: ChatTurnParams,
		options: { agentBinding: "TEDI_AGENT"; id: string },
	): Promise<void>;
	clearWorkflowDispatch(workflowInstanceId: string): Promise<void>;
}

import type { SessionHarness } from "@tedix/tedi-session/session-harness";
import type { Agent, Schedule, ScheduleOptions } from "agents";
import type { RecentTurn } from "./bridge-turn-input";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { ChatTurnParams } from "./chat-turn-input";
import type {
	ComputerCodeBinding,
	ComputerCodeRouting,
} from "./computer-codemode-routing";
import type { ComputerEnvironmentController } from "./computer-environment";
import type {
	ComputerWorkspaceScope,
	ScopedComputerWorkspace,
} from "./computer-workspace-scope";
import type { FacetWorkflowTurnInput } from "./delegated-work-lease";
import type { RecoverableCodemodeRuntimeHandle } from "./durable-codemode-recovery";
import type { MirrorFailedTurnOpts } from "./ledger-mirror";
import type { RuntimeAdmissionDO } from "./runtime-admission-do";
import type { State } from "./runtime-state";
import type { WorkflowImageCleanup } from "./workflow-image-cleanup";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";
import type { WorkstationProcessCancelInput } from "./workstation-inputs";
import type { WorkstationTurnContext } from "./workstation-turn-context";

export type WorkflowTerminalPoll = {
	workflowInstanceId: string;
	attempt: number;
	/** Distinguishes a new poll series from alarms for the previous run. */
	redriveCount?: number;
	/** The recurring Work lease owns the next observation. */
	renewal?: boolean;
};

export interface RuntimeWorkflowHost {
	getPlatformClient(): Promise<HttpPlatformClient | null>;
	suppressCronAfterBudgetFailure(
		workflowId: string,
		reason: string,
	): Promise<void>;
	settleWorkflowFailure(
		workflowId: string,
		error: string,
		options?: { assistantText?: string },
	): Promise<void>;
	settleWorkflowSuccess(workflowId: string, result?: unknown): Promise<void>;
	ctx: DurableObjectState<{}>;
	reconcileChatWorkflowTerminal(input: WorkflowTerminalPoll): Promise<boolean>;
	broadcast: Agent<Cloudflare.Env, State>["broadcast"];
	broadcastWorkflowFailure(workflowId: string, error: string): void;
	mirrorWorkflowFailure(
		workflowId: string,
		error: string,
		assistantText?: string,
	): Promise<void>;
	clearFanoutSlot(workflowInstanceId: string): Promise<void>;
	stampCronExecution(stamp: {
		phase: "started" | "finished";
		fireKey: string;
		cronName: string;
		runId?: string;
		startedAt: string;
		finishedAt?: string;
		status?: "success" | "failure";
		transitions?: Record<string, unknown>;
		error?: string;
	}): Promise<void>;
	clearWorkflowDispatch(
		workflowInstanceId: string,
		imageCleanup?: "terminal" | "cancelled",
	): Promise<void>;
	workflowTerminalReconciliations: Map<string, Promise<boolean>>;
	reconcileChatWorkflowTerminalInner(
		input: WorkflowTerminalPoll,
	): Promise<boolean>;
	getWorkflowStatus: Agent<Cloudflare.Env, State>["getWorkflowStatus"];
	onWorkflowComplete(
		workflowName: string,
		workflowId: string,
		result?: unknown,
	): Promise<void>;
	redriveTransientWorkflow(
		key: string,
		context: WorkflowDispatchContext,
		poll: WorkflowTerminalPoll,
		error: string,
	): Promise<void>;
	recordWorkflowRetryOwnership(
		context: WorkflowDispatchContext,
		payload: Record<string, unknown>,
	): Promise<void>;
	schedule<T>(
		delay: number,
		callback:
			| "reconcileChatWorkflowStart"
			| "reconcileChatWorkflowTerminal"
			| "cleanupChatWorkflowImages",
		payload: T,
		options: ScheduleOptions,
	): Promise<Schedule<T>>;
	assertChatTurnActive(runId: string | null | undefined): Promise<void>;
	restartWorkflow: Agent<Cloudflare.Env, State>["restartWorkflow"];
	isWorkflowRunCanceled(runId: string): Promise<boolean>;
	computerEnvironment(
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ComputerEnvironmentController;
	cancelWorkstationJobTool(
		input: Omit<WorkstationProcessCancelInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown>;
	computerWorkspace(scope: ComputerWorkspaceScope): ScopedComputerWorkspace;
	computerCodeRouting: ComputerCodeRouting;
	getDurableCodemodeRuntime(
		scope: ComputerCodeBinding,
	): Promise<RecoverableCodemodeRuntimeHandle>;
	cleanupChatWorkflowImages(input: {
		workflowInstanceId: string;
		runId: string;
		intent: "terminal" | "cancelled";
		attempt?: number;
	}): Promise<void>;
	workflowImageCleanup: WorkflowImageCleanup | undefined;
	runtimeAdmission(): RuntimeAdmissionDO | null;
	state: State;
	completeRuntimeTurn(
		runId: string,
		sourceId: string,
		receipt: unknown,
	): Promise<void>;
	env: Cloudflare.Env;
	enrollFacetDispatchRun(runId: string): Promise<void>;
	imageCleanupJournal(): WorkflowImageCleanup;
	getMaxConcurrentWorkItems(): Promise<number>;
	liveWorkItemSlots: Map<string, string>;
	acceptRuntimeTurn(
		runId: string,
		sessionKey: string,
		input: unknown,
		reuseAccepted?: boolean,
	): Promise<void>;
	recordWorkflowDispatch(
		workflowInstanceId: string,
		ctx: {
			runId: string;
			traceId?: string;
			sessionKey: string;
			userText: string;
			userTs: number;
			workItemId?: string;
			/** Cron execution-stamp identity for cron-fired turns (see onCronFire). */
			cron?: WorkflowDispatchContext["cron"];
		},
	): Promise<boolean>;
	dispatchAdmittedChatWorkflow(
		binding: "CHAT_TURN_WORKFLOW",
		params: ChatTurnParams & Pick<FacetWorkflowTurnInput, "operatorConsent">,
		options: {
			id: string;
			agentBinding: "TEDI_AGENT";
			reconfirmStarted?: boolean;
		},
	): Promise<void>;
	name: string;
	sessionHarness: SessionHarness;
	mirrorFailedTurn(input: {
		sessionKey: string;
		/** Pre-built stable runId (`{tediId}:{surface}:{turnKey}`) for this turn. */
		runId: string;
		/** Cross-layer request trace propagated from the MCP gateway, when present. */
		traceId?: string;
		user: RecentTurn;
		assistant?: RecentTurn;
		error: string;
		/** Recovery-exhaustion context, attached to the `run.failed` payload. */
		recovery?: MirrorFailedTurnOpts["recovery"];
	}): Promise<void>;
	workflowEvent: (
		name: string,
		payload: unknown,
		seq?: number,
	) => { type: "event"; event: string; payload: unknown; seq?: number };
	unknownRecord: (value: unknown) => Record<string, unknown> | null;
	identityValue: (value: string | null | undefined) => string | undefined;
}

import { releaseOnExit } from "./rpc-lifetime";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { type ToolSet } from "ai";
import { originalAcquisitionAuthority } from "./computer-acquisition";
import { ComputerEnvironmentController } from "./computer-environment";
import type { ComputerEnvironment } from "./computer-environment-types";
import { createComputerEnvironmentTools } from "./computer-environment-tools";
import {
	canDispatchComputerExecutionWake,
	collectComputerExecutionWake,
	computerExecutionProvenance,
	computerExecutionWakeDelaySeconds,
	computerExecutionWakeKey,
	type ComputerExecutionWakeRecord,
	resolveComputerExecutionWake,
} from "./computer-execution-wake";
import { ComputerWorkflowContinuation } from "./computer-workflow-continuation";
import { type ComputerWorkspaceScope } from "./computer-workspace-scope";
import { ConversationFacet } from "./conversation-facet";
import { isDuplicateWorkflowInstanceError } from "./durable-messages-send";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-turn-identity";
import {
	logTediRuntimeFailure,
	logTediRuntimeState,
} from "./runtime-failure-log";
import type { RuntimeWorkstationHost } from "./runtime-workstation-host";
import { operateComputerFiles, startWorkstationDevServer } from "./workstation";
import {
	withWorkstationTurnContext,
	type WorkstationTurnContext,
} from "./workstation-turn-context";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export const runtimeComputerExecution = {
	computerEnvironment(
		this: RuntimeWorkstationHost,
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ComputerEnvironmentController {
		const workspace = this.computerWorkspace(scope);
		return new ComputerEnvironmentController(
			this.ctx.storage,
			`computer-environment:${workspace.id}`,
			{
				open: (preparation, executionId, work, confirmed) =>
					this.requestWorkstationTool(
						{
							preparation,
							executionId,
							reason: "Open task computer",
							attemptId: work?.attemptId,
							workItemId: work?.workItemId,
						},
						turnContext,
						confirmed,
					),
				close: (selected) =>
					this.releaseWorkstationTool(
						{
							...selected,
							preserveChanges: selected.preparation === "repository",
						},
						turnContext,
					),
				status: (selected, timeoutMs, refreshNative) =>
					this.readWorkstationStatusTool(
						selected,
						turnContext,
						timeoutMs,
						refreshNative ? selected.revalidationId : undefined,
					),
				files: async (selected, operation, input) => {
					await this.ensureIdentity();
					if (!this.state.tediId || !this.state.slug)
						throw new Error("Tedi identity is not resolved");
					return operateComputerFiles(
						this.env,
						{
							tediId: this.state.tediId,
							slug: this.state.slug,
							orgId: this.state.orgId,
						},
						withWorkstationTurnContext(
							{ ...input, ...selected, operation },
							await this.resolveWorkstationTurnBinding(turnContext),
						),
					);
				},
				devServer: async (selected, input) => {
					await this.ensureIdentity();
					if (!this.state.tediId || !this.state.slug)
						throw new Error("Tedi identity is not resolved");
					return startWorkstationDevServer(
						this.env,
						{
							tediId: this.state.tediId,
							slug: this.state.slug,
							orgId: this.state.orgId,
						},
						withWorkstationTurnContext(
							{ ...selected, ...input, waitForPortMs: 15_000 },
							await this.resolveWorkstationTurnBinding(turnContext),
						),
					);
				},
				start: (selected, input) =>
					this.startWorkstationProcessTool(
						{ ...selected, ...input, kind: "command" },
						turnContext,
					),
				read: (selected, id) =>
					this.readWorkstationJobTool({ ...selected, jobId: id }, turnContext),
				wait: (selected, id, timeoutMs) =>
					this.waitWorkstationJobTool(
						{ ...selected, jobId: id, timeoutMs },
						turnContext,
					),
				cancel: (selected, id) =>
					this.cancelWorkstationJobTool(
						{ ...selected, jobId: id },
						turnContext,
					),
			},
			undefined,
			turnContext?.runId,
			{
				retained: (execution) =>
					this.armComputerExecutionWake(scope, turnContext, execution, false),
				detached: ({ command, environment, executionId }) =>
					this.armComputerExecutionWake(scope, turnContext, {
						command,
						environment,
						executionId,
					}),
				collected: (executionId) =>
					collectComputerExecutionWake(
						this.ctx.storage,
						executionId,
						turnContext,
					),
			},
			{
				captureAuthority: async () => {
					if (turnContext?.runId)
						await this.assertChatTurnActive(turnContext.runId);
					return originalAcquisitionAuthority(
						this.ctx.storage,
						() => this.getPlatformClient(),
						{
							runId: turnContext?.runId,
							workItemId: turnContext?.workItemId,
							tediId: this.state.tediId ?? undefined,
						},
					);
				},
			},
		);
	},
	async armComputerExecutionWake(
		this: RuntimeWorkstationHost,
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
		execution: {
			command: string;
			environment: ComputerEnvironment;
			executionId: string;
		},
		scheduleNotification = true,
	): Promise<void> {
		// A delegated-run scope is keyed by Work Item, so the conversation the
		// wake must land in comes from the live turn rather than the scope.
		const { sessionKey, workItemId } = computerExecutionProvenance(
			scope,
			turnContext,
			this.activeTurnBinding,
			null,
		);
		if (!sessionKey) {
			if (workItemId)
				throw new Error(
					"computer_continuation_failed: detached Work execution has no owning session",
				);
			console.warn(
				`[computer.wake] no session key for detached execution ${execution.executionId}; completion will not wake this tedi`,
			);
			return;
		}
		const record: ComputerExecutionWakeRecord = {
			attempt: 0,
			command: execution.command,
			detachedAt: Date.now(),
			environment: execution.environment,
			executionId: execution.executionId,
			sessionKey,
			...(workItemId ? { workItemId } : {}),
			...(turnContext?.runId ? { launchedByRunId: turnContext.runId } : {}),
			...(turnContext?.homeRunId ? { homeRunId: turnContext.homeRunId } : {}),
		};
		await new ComputerWorkflowContinuation(this.ctx.storage).register(record);
		// Work-owned execution is resumed by its original workflow and Attempt.
		// Legacy Work records remain evidence; they cannot become unfenced cron turns.
		// Pre-dispatch retention must not race the inline result with a chat wake.
		if (!scheduleNotification || !canDispatchComputerExecutionWake(record))
			return;
		await this.schedule(
			computerExecutionWakeDelaySeconds(0),
			"onComputerExecutionWake",
			{ executionId: execution.executionId },
			{ idempotent: true, retry: { maxAttempts: 3 } },
		);
	},
	async onComputerExecutionWake(
		this: RuntimeWorkstationHost,
		input: { executionId: string },
	): Promise<void> {
		const key = computerExecutionWakeKey(input.executionId);
		const record = await this.ctx.storage.get<ComputerExecutionWakeRecord>(key);
		// The model already collected it (or cancelled it): nothing is owed.
		if (!record) return;
		if (!canDispatchComputerExecutionWake(record)) return;
		let receipt: Record<string, unknown> = {};
		try {
			receipt =
				asRecord(
					await this.readWorkstationJobTool(
						{ ...record.environment, jobId: record.executionId },
						null,
					),
				) ?? {};
		} catch (e) {
			// A transient read failure is not evidence about the process. Re-arm.
			console.warn(
				`[computer.wake] status read failed for ${record.executionId}`,
				{ exception: exceptionTopology(e) },
			);
		}
		const decision = resolveComputerExecutionWake(record, receipt, Date.now());
		if (decision.action === "abandon") {
			console.warn(
				`[computer.wake] dropped execution ${record.executionId}: ${decision.reason}`,
			);
			await this.ctx.storage.delete(key);
			return;
		}
		// A wake dispatched into a conversation that is mid-turn would race that
		// turn's own settlement, and that turn may still collect the command
		// itself. Wait for the same stability the scheduler waits for.
		if (decision.action === "wake") {
			const facet = await this.subAgent(
				ConversationFacet,
				record.sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_"),
			);
			using _facet = releaseOnExit(facet);
			if (!(await facet.waitUntilStable({ timeout: 30_000 }))) {
				await this.rearmComputerExecutionWake(key, record, record.attempt + 1);
				return;
			}
		}
		if (decision.action === "rearm") {
			await this.rearmComputerExecutionWake(key, record, decision.attempt);
			return;
		}
		// Delete BEFORE dispatch: the wake is owed exactly once, and a duplicate
		// notification is worse than a lost re-arm.
		await this.ctx.storage.delete(key);
		await this.dispatchComputerExecutionWake(record, decision.text);
	},
	async rearmComputerExecutionWake(
		this: RuntimeWorkstationHost,
		key: string,
		record: ComputerExecutionWakeRecord,
		attempt: number,
	): Promise<void> {
		await this.ctx.storage.put<ComputerExecutionWakeRecord>(key, {
			...record,
			attempt,
		});
		// The SDK deletes the running row after this callback returns. Reusing
		// that row would leave no wake scheduled.
		await this.schedule(
			computerExecutionWakeDelaySeconds(attempt),
			"onComputerExecutionWake",
			{ executionId: record.executionId },
			{ idempotent: false, retry: { maxAttempts: 3 } },
		);
	},
	async dispatchComputerExecutionWake(
		this: RuntimeWorkstationHost,
		record: ComputerExecutionWakeRecord,
		userText: string,
	): Promise<void> {
		if (!canDispatchComputerExecutionWake(record)) return;
		const { tediId, slug } = this.state;
		if (!tediId) return;
		const clientRequestId = `computer-exec:${record.executionId}`;
		const runId = buildRunId(tediId, clientRequestId, "cron");
		await this.acceptRuntimeTurn(runId, record.sessionKey, {
			kind: "computer_wake",
			record,
			userText,
		});
		const workflowInstanceId = buildWorkflowInstanceId(clientRequestId);
		const userTs = Date.now();
		const recorded = await this.recordWorkflowDispatch(workflowInstanceId, {
			runId,
			sessionKey: record.sessionKey,
			userText,
			userTs,
			...(record.workItemId ? { workItemId: record.workItemId } : {}),
		});
		if (!recorded) {
			logTediRuntimeState("tedi.computer.wake_context_unavailable", "error");
			return;
		}
		try {
			await this.dispatchAdmittedChatWorkflow(
				"CHAT_TURN_WORKFLOW",
				{
					agentName: this.name,
					clientRequestId,
					conversationId: buildTediConversationId({
						tediRef: slug || tediId,
						sessionKey: record.sessionKey,
					}),
					runId,
					sessionKey: record.sessionKey,
					trustedInstructionOrigin: "computer_execution",
					userText,
					userTs,
					...(record.workItemId ? { workItemId: record.workItemId } : {}),
				},
				{ agentBinding: "TEDI_AGENT", id: workflowInstanceId },
			);
		} catch (e) {
			if (!isDuplicateWorkflowInstanceError(e))
				await this.clearWorkflowDispatch(workflowInstanceId);
			logTediRuntimeFailure("tedi.computer.wake_dispatch_failed", e, "error");
		}
	},
	workstationAiTool(
		this: RuntimeWorkstationHost,
		scope: ComputerWorkspaceScope,
		turnContext: WorkstationTurnContext | null,
	): ToolSet {
		return createComputerEnvironmentTools(
			this.workspaceAiTools(scope, turnContext),
			this.computerEnvironment(scope, turnContext),
		);
	},
};

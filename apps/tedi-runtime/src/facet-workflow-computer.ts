import { ComputerWorkflowContinuation } from "./computer-workflow-continuation";
import {
	type ComputerContinuationReadDeps,
	observeComputerWorkflowProgress,
} from "./computer-workflow-observation";
import type { ComputerWorkflowSegmentResult } from "./computer-workflow-segment";
import { computerWorkspaceScope } from "./computer-workspace-scope";
import type {
	FacetWorkflowTurnInput,
	FacetWorkflowTurnResult,
} from "./chat-turn-input";
import { withDelegatedWorkLease } from "./delegated-work-lease";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export const facetWorkflowComputer = {
	facetComputerReadDeps(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput,
	): ComputerContinuationReadDeps {
		const scope = computerWorkspaceScope(input);
		return {
			selected: async () => ({
				environment: await this.computerEnvironment(scope, input).selected(),
				ownerRunId: await this.ctx.storage.get<string>(
					`computer-environment:${this.computerWorkspace(scope).id}:owner`,
				),
			}),
			read: async (record) =>
				asRecord(
					await this.readWorkstationJobTool(
						{ ...record.environment, jobId: record.executionId },
						input,
					),
				) ?? {},
		};
	},
	/** Workflow polling is observation under the original, still-live Attempt. */
	async readFacetComputerExecutions(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput & { executionIds: string[] },
	): Promise<{ ready: boolean; retryAfterSeconds: number }> {
		return this.keepAliveWhile(async () => {
			await this.ensureIdentity();
			if (!input.workItemId || !input.homeRunId)
				throw new Error(
					"computer_continuation_failed: missing delegated identity",
				);
			return observeComputerWorkflowProgress(input, {
				tediId: this.state.tediId,
				sequence: () => this.stepEventSequence.next(),
				publish: (event) => this.eventOutbox.publish(event),
				read: (observationStarted) =>
					withDelegatedWorkLease(
						input,
						{
							storage: this.ctx.storage,
							getClient: () => this.getPlatformClient(),
							tediId: this.state.tediId,
							isSettled: () => false,
							assertActive: () => this.assertChatTurnActive(input.runId),
							arm: () => this.armDelegatedWorkLeaseRenewal(input.runId),
							requireActiveAttempt: true,
							keepRenewal: () => true,
						},
						() =>
							new ComputerWorkflowContinuation(this.ctx.storage).read(input, {
								...this.facetComputerReadDeps(input),
								observationStarted,
							}),
					),
			});
		});
	},
	/** Only a final segment gets the canonical assistant row and terminal ledger. */
	async commitFacetWorkflowSegment(
		this: RuntimeFacetTurnsHost,
		input: FacetWorkflowTurnInput & { dailyLog?: boolean },
		result: ComputerWorkflowSegmentResult,
	): Promise<FacetWorkflowTurnResult> {
		const commit = async (segment: ComputerWorkflowSegmentResult) => {
			await this.commitAssistantTurn({
				...input,
				assistantText: segment.text,
				stopReason: segment.stopReason,
				toolCalls: segment.toolCalls,
				suppressMemoryEffects: segment.suppressMemoryEffects,
				facetUsage: segment.facetUsage,
				...(segment.modelIdentity && !segment.suppressMemoryEffects
					? { modelIdentity: segment.modelIdentity }
					: {}),
			});
		};
		const segment =
			input.workItemId && input.homeRunId
				? await new ComputerWorkflowContinuation(this.ctx.storage).settle(
						input,
						result,
						commit,
					)
				: (await commit(result), result);
		return {
			text: segment.text,
			stopReason: segment.stopReason,
			toolCalls: segment.toolCalls,
			...(segment.pendingComputerExecutions
				? { pendingComputerExecutions: segment.pendingComputerExecutions }
				: {}),
		};
	},
};

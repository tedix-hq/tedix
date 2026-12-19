import { deriveIdempotencyKey } from "@tedix/tedi-session/session-turns";
import {
	observeDelegatedWorkLeaseWorkflow,
	renewDelegatedWorkLease,
	scheduleDelegatedWorkLeaseRenewal,
	validateDelegatedWorkLeaseWorkflow,
} from "./delegated-work-lease-renewal";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";

export const facetWorkflowLease = {
	/**
	 * Arm the durable renewal of this run's Work Attempt.
	 *
	 * The ordinary schedule this DO already uses for Workflow terminality and
	 * detached commands, for the same reason: a timer in the isolate dies with
	 * the isolate, and a delegated turn that goes quiet across an eviction used
	 * to lose its Work authority permanently.
	 */
	async armDelegatedWorkLeaseRenewal(
		this: RuntimeFacetTurnsHost,
		runId: string,
	): Promise<void> {
		await scheduleDelegatedWorkLeaseRenewal(
			runId,
			this.scheduleEvery.bind(this),
		);
	},
	/** The SDK recurs after callback completion; stop the interval when no lease is owed. */
	async onDelegatedWorkLeaseRenewal(
		this: RuntimeFacetTurnsHost,
		input: { runId: string },
		schedule?: { id: string },
	): Promise<void> {
		const retained = await renewDelegatedWorkLease(input.runId, {
			storage: this.ctx.storage,
			getClient: () => this.getPlatformClient(),
			isSettled: (record) =>
				Boolean(
					this.sessionRepo.findTurnByIdempotencyKey(
						record.sessionKey,
						deriveIdempotencyKey(record.runId, "assistant"),
					),
				),
			validateWorkflow: (record) =>
				validateDelegatedWorkLeaseWorkflow(record, {
					storage: this.ctx.storage,
				}),
			observeWorkflow: (record) =>
				observeDelegatedWorkLeaseWorkflow(record, {
					storage: this.ctx.storage,
					reconcile: (workflowInstanceId) =>
						this.reconcileChatWorkflowTerminal({
							workflowInstanceId,
							attempt: 0,
							renewal: true,
						}),
				}),
			assertActive: (runId) => this.assertChatTurnActive(runId),
			cancel: (runId, reason) => this.recordWorkflowCancellation(runId, reason),
			rearm: () => this.armDelegatedWorkLeaseRenewal(input.runId),
		});
		if (!retained && schedule) await this.cancelSchedule(schedule.id);
	},
};

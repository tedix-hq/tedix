import type { ChatTurnParams } from "./chat-turn-input";
import {
	AcquisitionDeadline,
	computerAcquisitionKey,
	originalAcquisitionAuthority,
	reconcileComputerAcquisition,
} from "./computer-acquisition";
import { computerEffectKey } from "./computer-environment-receipts";
import { reconcileComputerEffect } from "./computer-repository-readers";
import { configuredRuntimeTools } from "./configured-tool-surface";
import { withDelegatedWorkLease } from "./delegated-work-lease";
import { delegatedTurnAuthority } from "./delegation-authority";
import { mcpTurnSurfaceTrust } from "./mcp-caller-trust";
import {
	RuntimeAdmissionDO,
	readStoredRuntimeAdmission,
} from "./runtime-admission-do";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";

export function buildFacetToolRecovery() {
	return {
		async enrollFacetDispatchRun(
			this: RuntimeFacetTurnsHost,
			runId: string,
		): Promise<void> {
			await this.assertChatTurnActive(runId);
			await this.facetDispatchJournal.enroll(runId);
		},
		async reconcileFacetToolEffect(
			this: RuntimeFacetTurnsHost,
			runId: string,
			toolCallId: string,
		) {
			await this.assertChatTurnActive(runId);
			const acquisition = await new AcquisitionDeadline(20_000).run(
				reconcileComputerAcquisition(
					this.ctx.storage,
					runId,
					`${runId}:${toolCallId}`,
					async (receipt) => {
						if (receipt.work && receipt.work.tediId !== this.state.tediId)
							throw new Error("Computer acquisition executor changed");
						await this.assertChatTurnActive(runId);
						await originalAcquisitionAuthority(
							this.ctx.storage,
							() => this.getPlatformClient(),
							{
								runId,
								workItemId: receipt.work?.workItemId,
								attemptId: receipt.work?.attemptId,
								tediId: this.state.tediId ?? undefined,
							},
						);
					},
				),
			);
			if (acquisition) return acquisition;
			const execution = await reconcileComputerEffect(
				this.ctx.storage,
				`${runId}:${toolCallId}`,
				(environment, jobId) =>
					this.readWorkstationJobTool({ ...environment, jobId }, null),
			);
			const rejected = await this.facetDispatchJournal.rejected(
				runId,
				toolCallId,
				async () =>
					(await this.ctx.storage.get(
						computerEffectKey(`${runId}:${toolCallId}`),
					)) !== undefined ||
					(await this.ctx.storage.get(
						computerAcquisitionKey(`${runId}:${toolCallId}`),
					)) !== undefined,
			);
			return (
				execution ??
				(await this.facetDispatchJournal.returned(runId, toolCallId)) ??
				rejected
			);
		},
		/** Rebuild closures after a parent reset from the immutable admitted dispatch.
		 * Never re-enroll a call or clear its durable dispatch receipt. */
		async restoreFacetTurnTools(
			this: RuntimeFacetTurnsHost,
			runId: string,
		): Promise<void> {
			if (this.activeFacetTurnTools.has(runId)) return;
			await this.facetWorkflowTurns.run(`restore-tools:${runId}`, async () => {
				if (this.activeFacetTurnTools.has(runId)) return;
				await this.assertChatTurnActive(runId);
				const dispatch = await this.ctx.storage.get<{ params: ChatTurnParams }>(
					`runtime-admission-workflow:${runId}`,
				);
				const params = dispatch?.params;
				if (!params || params.runId !== runId) return;
				await this.ensureIdentity();
				if (!this.state.tediId || !this.state.orgId)
					throw new Error("Runtime admission requires stored tenant identity");
				// Dispatch admits a turn without a gate on an object that was never
				// initialized for runtime admission (`runtimeAdmission()` is null), so
				// restoration follows the same rule. The journaled dispatch and the
				// active-turn check above remain the authority.
				const admission = readStoredRuntimeAdmission(
					this.ctx.storage,
					this.ctx.id.toString(),
				)
					? new RuntimeAdmissionDO(this.ctx.storage, {
							objectId: this.ctx.id.toString(),
							tediId: this.state.tediId,
							orgId: this.state.orgId,
						})
					: null;
				const accepted = await admission?.assertAcceptedTurn({
					runId,
					sessionKey: params.sessionKey,
					principalId: this.state.tediId,
				});
				const originalParams = JSON.stringify(params);
				await withDelegatedWorkLease(
					params,
					{
						storage: this.ctx.storage,
						getClient: () => this.getPlatformClient(),
						tediId: this.state.tediId,
						isSettled: () => false,
						assertActive: () => this.assertChatTurnActive(runId),
						arm: () => this.armDelegatedWorkLeaseRenewal(runId),
						requireActiveAttempt: true,
						keepRenewal: () => true,
					},
					async () => {
						const setup = await this.prepareMcpFacetTurn({
							...params,
							userMessage: params.userText,
							trust: mcpTurnSurfaceTrust(params),
							toolsOnly: true,
						});
						await this.assertChatTurnActive(runId);
						const current = this.ctx.storage.kv.get<{ params: ChatTurnParams }>(
							`runtime-admission-workflow:${runId}`,
						);
						if (
							JSON.stringify(current?.params) !== originalParams ||
							(accepted &&
								(accepted.owner.tediId !== this.state.tediId ||
									accepted.owner.orgId !== this.state.orgId))
						)
							throw new Error(
								"Original tool registry dispatch changed during restoration",
							);
						if (admission && accepted)
							admission.assertAcceptedTurnSync({ runId, expected: accepted });
						this.activeFacetTurnTools.set(
							runId,
							params.executionRestriction
								? {}
								: configuredRuntimeTools(
										setup.tools,
										this.state.toolPolicy?.runtimeTools,
									),
						);
						this.activeFacetTurnConversations.set(runId, params.conversationId);
						const authority = delegatedTurnAuthority({
							delegated: Boolean(params.workItemId && params.homeRunId),
							envelope: params.authorityEnvelope,
							mode: params.authorityMode,
						});
						if (authority)
							this.activeFacetTurnAuthorities.set(runId, authority);
					},
				);
			});
		},
	};
}

import {
	ModelFallbackStepSchema,
	type ModelFallbackStep,
} from "@tedix/api-contract/schemas/model-fallback";
import { configuredRuntimeTools } from "./configured-tool-surface";
import type { ChatTurnParams } from "./chat-turn-input";
import {
	AcquisitionDeadline,
	computerAcquisitionKey,
	originalAcquisitionAuthority,
	reconcileComputerAcquisition,
} from "./computer-acquisition";
import { computerEffectKey } from "./computer-environment-receipts";
import { reconcileComputerEffect } from "./computer-repository-readers";
import { facetToolResultIndicatesFailure } from "./cron-turn-outcome";
import { withDelegatedWorkLease } from "./delegated-work-lease";
import {
	delegatedTurnAuthority,
	evaluateDelegatedFacetTool,
} from "./delegation-authority";
import { emitDelegationAuthorityRuntimeEvent } from "./delegation-authority-telemetry";
import { runWithDelegationDeadline } from "./delegation-budget";
import {
	awaitRebuiltFacetRegistry,
	FACET_REGISTRY_REBUILD_WAIT_MS,
} from "./facet-registry-rebuild";
import { mcpTurnSurfaceTrust } from "./mcp-caller-trust";
import { nativeToolAutonomy } from "./native-tool-autonomy";
import { digestObserverToolResult } from "./observer-execution-evidence";
import { logTediProxiedToolFailure } from "./facet-failure-log";
import { markFacetToolDispatch } from "./runtime-latency-markers";
import {
	RuntimeAdmissionDO,
	readStoredRuntimeAdmission,
} from "./runtime-admission-do";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { identityValue } from "./facet-turn-context";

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

export function buildFacetToolDispatch(
	restoreFacetTurnTools: (
		this: RuntimeFacetTurnsHost,
		runId: string,
	) => Promise<void>,
) {
	return {
		/** Ledger one model fallback as a step.retry on the run's conversation. */
		async recordModelFallback(
			this: RuntimeFacetTurnsHost,
			input: { runId: string; step: ModelFallbackStep },
		): Promise<void> {
			await this.assertChatTurnActive(input.runId);
			// Same rebuild as a tool call: after a parent reset, or when a later turn
			// of the session re-drives this run's pending submission, the run is
			// admitted but its conversation is no longer pinned in memory.
			await restoreFacetTurnTools.call(this, input.runId);
			const step = ModelFallbackStepSchema.parse(input.step);
			const conversationId = this.activeFacetTurnConversations.get(input.runId);
			if (!conversationId || !this.state.tediId)
				throw new Error("Model fallback has no admitted conversation");
			const platform = await this.getPlatformClient();
			if (!platform) throw new Error("Model fallback ledger is unavailable");
			await platform.recordRuntimeEvent({
				id: crypto.randomUUID(),
				tediId: this.state.tediId,
				conversationId,
				runId: input.runId,
				kind: "step.retry",
				payload: { operation: "model_fallback", ...step },
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date().toISOString(),
			});
		},
		/** Policy auto-approval for one facet tool call; any doubt asks a person. */
		async facetToolApprovalDecision(
			this: RuntimeFacetTurnsHost,
			input: {
				runId: string;
				toolCallId: string;
				tool: string;
				args: unknown;
			},
		): Promise<{ autoApprove: boolean; critical: boolean }> {
			await this.assertChatTurnActive(input.runId);
			await restoreFacetTurnTools.call(this, input.runId);
			const tools = await awaitRebuiltFacetRegistry(
				() => this.activeFacetTurnTools.get(input.runId),
				{
					waitMs:
						this.facetRegistryRebuildWaitMs ?? FACET_REGISTRY_REBUILD_WAIT_MS,
				},
			);
			const conversationId = this.activeFacetTurnConversations.get(input.runId);
			if (!conversationId || !tools?.[input.tool]?.execute)
				return { autoApprove: false, critical: true };
			try {
				const replyRecipient =
					input.tool === "reply_to_email"
						? this.activeEmailReplyRecipients.get(input.runId)
						: undefined;
				const decision = await nativeToolAutonomy({
					api: this.env.API_SERVICE,
					organizationId: this.state.orgId,
					tediId: this.state.tediId,
					tool: input.tool,
					args: input.args,
					...(replyRecipient
						? { emailRecipients: { to: [replyRecipient] } }
						: {}),
				});
				if (!decision.autoApprove) return decision;
				await this.eventOutbox.publish({
					id: `${input.runId}:autonomy:${input.toolCallId}`,
					tediId: this.state.tediId,
					kind: "approval.resolved",
					conversationId,
					runId: input.runId,
					payload: {
						resolvedBy: "policy",
						policyVersion: 1,
						toolCallId: input.toolCallId,
						tool: input.tool,
						reason: decision.reason,
					},
					runtime: { backend: "cloudflare-agents" },
					createdAt: new Date().toISOString(),
				});
				return decision;
			} catch {
				return { autoApprove: false, critical: true };
			}
		},
		/** Facet tool proxy: authorize, dispatch, and record one live tool call. */
		async executeFacetTool(
			this: RuntimeFacetTurnsHost,
			input: {
				runId: string;
				toolCallId: string;
				tool: string;
				args: unknown;
				deadlineAt?: number;
			},
		): Promise<unknown> {
			await this.assertChatTurnActive(input.runId);
			// CALLEE-side duration only — the facet emits `facet_tool_wait` for the same
			// (runId, toolCallId). Wait minus callee is the resolve/RPC/queue cost of
			// the hop, which an end-to-end span alone could not separate from the tool.
			const enteredAt = Date.now();
			let authorityMs = 0;
			let executeMs = 0;
			// Retain failed and evicted calls for post-turn rationale.
			const stepNumber = this.bufferFacetToolCall(input.runId, input.tool);
			await restoreFacetTurnTools.call(this, input.runId);
			const tools = await awaitRebuiltFacetRegistry(
				() => this.activeFacetTurnTools.get(input.runId),
				{
					waitMs:
						this.facetRegistryRebuildWaitMs ?? FACET_REGISTRY_REBUILD_WAIT_MS,
					deadlineAt: input.deadlineAt,
				},
			);
			const definition = tools?.[input.tool];
			let result: unknown;
			let finishReason = "facet-tool-proxy";
			const authorityContext = this.activeFacetTurnAuthorities.get(input.runId);
			const authorityVerdict = authorityContext
				? evaluateDelegatedFacetTool({
						envelope: authorityContext.envelope,
						mode: authorityContext.mode,
						tool: input.tool,
						args: input.args,
					})
				: null;
			if (authorityContext && authorityVerdict && this.state.tediId) {
				const authorityAt = Date.now();
				await emitDelegationAuthorityRuntimeEvent({
					// Observational: the verdict above already enforced. Publishing it
					// through the outbox keeps a ~1s ledger RPC off every delegated tool
					// call; `onLedgerMirror` drains the run before it settles.
					getRecorder: async () =>
						(await this.getPlatformClient())
							? {
									recordRuntimeEvent: async (event) => {
										await this.eventOutbox.publish(event);
									},
								}
							: null,
					tediId: this.state.tediId,
					runId: input.runId,
					stepNumber,
					tool: input.tool,
					mode: authorityContext.mode,
					envelope: authorityContext.envelope,
					verdict: authorityVerdict,
				});
				authorityMs = Date.now() - authorityAt;
			}
			const claimed = await this.facetDispatchJournal.claim(
				input,
				Boolean(definition?.execute) &&
					(!authorityVerdict || authorityVerdict.allowed),
			);
			if (authorityVerdict && !authorityVerdict.allowed) {
				finishReason = "facet-tool-authority-denied";
				result = {
					error: authorityVerdict.reason,
					code: "delegation_authority_denied",
				};
			} else if (!claimed || !definition?.execute) {
				finishReason = "facet-tool-unavailable";
				result = {
					code: "facet_tool_unavailable",
					error: `Tool "${input.tool}" is not available on this turn (no live registry for run ${input.runId}).`,
				};
			} else {
				const executedAt = Date.now();
				try {
					// Ledger bracket for native tools (MCP tools ledger themselves in
					// core `executeTool`); the conversation id was pinned when this
					// run's registry was installed, so a concurrent facet cannot
					// misattribute the row.
					const conversationId = this.activeFacetTurnConversations.get(
						input.runId,
					);
					const ledgerContext =
						this.state.tediId && conversationId
							? {
									tediId: this.state.tediId,
									runId: input.runId,
									conversationId,
								}
							: null;
					result = await this.nativeToolLedger.observe(
						ledgerContext,
						{
							name: input.tool,
							callId: input.toolCallId,
							args: input.args,
						},
						async () => {
							await this.assertChatTurnActive(input.runId);
							let commandAbort: AbortController | undefined;
							if (input.tool === "run_machine_command") {
								commandAbort = this.activeTurnAborts.get(input.runId);
								if (!commandAbort) {
									commandAbort = new AbortController();
									this.activeTurnAborts.set(input.runId, commandAbort);
								}
							}
							return runWithDelegationDeadline(
								input.deadlineAt,
								async (abortSignal) =>
									await definition.execute!(input.args as never, {
										abortSignal:
											commandAbort && abortSignal
												? AbortSignal.any([commandAbort.signal, abortSignal])
												: (commandAbort?.signal ?? abortSignal),
										context: undefined,
										messages: [],
										toolCallId: `${input.runId}:${input.toolCallId}`,
									}),
							);
						},
					);
					executeMs = Date.now() - executedAt;
					// Fail-soft MCP/Code Mode errors still count as failed tool execution.
					if (facetToolResultIndicatesFailure(result)) {
						finishReason = "facet-tool-error";
					}
				} catch (error) {
					executeMs = Date.now() - executedAt;
					finishReason = "facet-tool-error";
					const message =
						error instanceof Error ? error.message : String(error);
					logTediProxiedToolFailure(input.tool, error);
					result = { error: `Tool "${input.tool}" failed: ${message}` };
				}
				// Persist only a terminal marker, not the tool result. If this write
				// fails, the dispatch remains fenced across a reset.
				await this.facetDispatchJournal.markReturned(input, finishReason);
			}
			const resultDigest = await digestObserverToolResult(result);
			await this.completeFacetToolCall({
				finishReason,
				runId: input.runId,
				stepNumber,
				toolName: input.tool,
				...(resultDigest ? { resultDigest } : {}),
			});
			markFacetToolDispatch({
				tediId: identityValue(this.state.tediId) ?? null,
				runId: input.runId,
				toolCallId: input.toolCallId,
				tool: input.tool,
				calleeMs: Date.now() - enteredAt,
				authorityMs,
				executeMs,
				finishReason,
			});
			return result;
		},
	};
}

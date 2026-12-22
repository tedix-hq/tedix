import {
	ModelFallbackStepSchema,
	type ModelFallbackStep,
} from "@tedix/api-contract/schemas/model-fallback";
import { facetToolResultIndicatesFailure } from "./cron-turn-outcome";
import { evaluateDelegatedFacetTool } from "./delegation-authority";
import { emitDelegationAuthorityRuntimeEvent } from "./delegation-authority-telemetry";
import { runWithDelegationDeadline } from "./delegation-budget";
import {
	awaitRebuiltFacetRegistry,
	FACET_REGISTRY_REBUILD_WAIT_MS,
} from "./facet-registry-rebuild";
import { nativeToolAutonomy } from "./native-tool-autonomy";
import { digestObserverToolResult } from "./observer-execution-evidence";
import { logTediProxiedToolFailure } from "./facet-failure-log";
import { markFacetToolDispatch } from "./runtime-latency-markers";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import { identityValue } from "./facet-turn-context";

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

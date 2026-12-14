import { withCoreStore } from "@tedix/db/core-store/scope";
import { nativeToolPolicyApproval } from "./native-tool-approval";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	REPOSITORY_FEEDBACK_WAIT_TOOL,
	repositoryFeedbackWaitOutcome,
	repositoryFeedbackReadIds,
} from "./repository-feedback-wait";
import { selectRetainIndex } from "@tedix/context-core/compaction-boundary";
import { type Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { KEEP_RECENT_TOKENS } from "./pi-compaction";
import {
	defineTask,
	hook,
	GenerationTask,
	ToolTask,
	CompactionTask,
	type Extension,
	type ToolRegistration,
	type ToolExecutionResult,
	type TaskId,
	type EntryRecord,
} from "@earendil-works/pi-durable";
import { invalidateReadEvidence } from "./read-evidence";
import { assertFacetToolRegistryAvailable } from "./facet-turn-guard";
import { finalReportIsToolFree } from "./facet-turn-stop";
import { codeModeToolModelOutput } from "./codemode-model-output";
import { computerReadToolModelOutput } from "./computer-read-model-output";
import { computerExecutionModelOutput } from "./computer-execution-model-output";
import { browserScreenshotModelOutput } from "./browser-interaction-tools";
import { DelegationBudgetGate } from "./delegation-budget";
import type { ConversationFacet } from "./conversation-facet";
import type { ToolApproval } from "./conversation-facet-approvals";

/** Preserve projected JSON/text/media rather than passing raw receipts to Pi. */
function nativeToolOutput(output: unknown): ToolExecutionResult {
	if (output && typeof output === "object" && "type" in output) {
		if (output.type === "json" && "value" in output)
			return {
				output: [{ type: "text", text: JSON.stringify(output.value) }],
			};
		if (
			output.type === "text" &&
			"value" in output &&
			typeof output.value === "string"
		)
			return { output: [{ type: "text", text: output.value }] };
		if (
			output.type === "content" &&
			"value" in output &&
			Array.isArray(output.value)
		)
			return {
				output: output.value.map((part: unknown) => {
					if (part && typeof part === "object" && "type" in part) {
						if (
							part.type === "text" &&
							"text" in part &&
							typeof part.text === "string"
						)
							return { type: "text" as const, text: part.text };
						if (
							part.type === "image-data" &&
							"data" in part &&
							typeof part.data === "string" &&
							"mediaType" in part &&
							typeof part.mediaType === "string"
						)
							return {
								type: "image" as const,
								data: part.data,
								mimeType: part.mediaType,
							};
					}
					throw new Error(
						"Native Pi tool model projection contains unsupported content",
					);
				}),
			};
	}
	const serialized = JSON.stringify(output);
	if (serialized === undefined)
		throw new Error("Tool result has no durable JSON representation");
	return { output: [{ type: "text", text: serialized }] };
}
export const conversationPiExtension = {
	async piExtension(this: ConversationFacet): Promise<Extension> {
		if (this.state.executionRestriction && this.state.toolDescriptors.length)
			throw new Error("Restricted tool registry is not empty");
		const RepositoryFeedbackWaitTask = defineTask<
			{ runId: string; deadlineAt: number; priorReadIds: string[] },
			{ phase: "wait"; revision: number },
			"feedback_received" | "timeout" | "cancelled"
		>({
			name: "tedix.repository-feedback-wait",
			version: 1,
			initial: () => ({ phase: "wait", revision: 0 }),
			phases: {
				wait: async (task, runtime, context) => {
					const { runId, deadlineAt, priorReadIds } = task.input;
					const messages =
						Date.now() < deadlineAt
							? await this["runSteering"].inspect(runId)
							: [];
					const outcome = repositoryFeedbackWaitOutcome(
						Date.now(),
						deadlineAt,
						priorReadIds,
						messages,
					);
					if (outcome) {
						await runtime.commit(
							() => ({
								status: "terminal",
								outcome: { status: "completed", result: outcome },
							}),
							context,
						);
						return;
					}
					await runtime.sleepUntil(
						Math.min(Date.now() + 1000, deadlineAt),
						{ phase: "wait", revision: task.state.checkpoint.revision + 1 },
						context,
					);
				},
			},
			abort: async (_task, runtime, context) => {
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: {
							status: "aborted",
							reason: "repository feedback wait cancelled",
							result: "cancelled",
						},
					}),
					context,
				);
			},
		});
		const tools: ToolRegistration[] = this.state.toolDescriptors.map(
			(descriptor) => {
				return {
					name: descriptor.name,
					description: descriptor.description,
					parameters: descriptor.inputSchema as object,
					replay:
						descriptor.name === REPOSITORY_FEEDBACK_WAIT_TOOL
							? "safe"
							: "unsafe",
					execute: async (args, api, context) => {
						this["assertToolRegistryAvailable"]();
						const denied = this.state.delegationBudget
							? await new DelegationBudgetGate(this["ctx"].storage).claim(
									this["requireRunId"](),
									api.callId,
								)
							: null;
						if (denied) {
							this["stopDelegationBudget"](denied);
							return {
								...nativeToolOutput({ error: denied }),
								control: { terminate: true },
							};
						}
						const reviewWait =
							descriptor.name === REPOSITORY_FEEDBACK_WAIT_TOOL;
						const reviewWindowKey = `repository-feedback-wait:${this["requireRunId"]()}`;
						type ReviewWindow = {
							callId: string;
							deadlineAt: number;
							priorReadIds: string[];
						};
						const retainedWindow = reviewWait
							? await this["ctx"].storage.get<ReviewWindow>(reviewWindowKey)
							: undefined;
						const result = retainedWindow
							? { deadlineAt: retainedWindow.deadlineAt }
							: await (
									await this["parent"]()
								).executeFacetTool({
									args,
									runId: this["requireRunId"](),
									tool: descriptor.name,
									toolCallId: api.callId,
									deadlineAt: this.state.delegationBudget?.deadlineAt,
								});
						const releaseResult = this["heapProxy"].holdToolResult(result);
						try {
							try {
								assertFacetToolRegistryAvailable(result);
							} catch (error) {
								this["setState"]({
									...this.state,
									toolRegistryUnavailableRunId: this.state.runId,
								});
								throw error;
							}
							let projected: unknown = result;
							if (
								reviewWait &&
								result !== null &&
								typeof result === "object" &&
								"deadlineAt" in result &&
								typeof result.deadlineAt === "number" &&
								Number.isFinite(result.deadlineAt)
							) {
								const runId = this["requireRunId"]();
								const deadlineAt = Math.min(
									result.deadlineAt,
									this.state.delegationBudget?.deadlineAt ??
										Number.POSITIVE_INFINITY,
								);
								const priorReadIds =
									retainedWindow?.priorReadIds ??
									repositoryFeedbackReadIds(
										await this["runSteering"].inspect(runId),
									);
								const window =
									retainedWindow ??
									(await this["ctx"].storage.transaction(async (tx) => {
										const prior = await tx.get<ReviewWindow>(reviewWindowKey);
										if (prior) return prior;
										const next = {
											callId: api.callId,
											deadlineAt,
											priorReadIds,
										};
										await tx.put(reviewWindowKey, next);
										return next;
									}));
								if (window.callId !== api.callId) {
									projected = { status: "already_waited" };
								} else {
									const savedTask = await api.memo<number>(
										"tedix-repository-feedback-wait",
										context,
									);
									const taskId =
										savedTask ??
										(await api.createTask(
											RepositoryFeedbackWaitTask,
											{
												runId,
												deadlineAt: Math.min(window.deadlineAt, deadlineAt),
												priorReadIds: window.priorReadIds,
											},
											{ ownership: { kind: "task", taskId: api.taskId } },
											context,
										));
									const id = await api.memo<number>(
										"tedix-repository-feedback-wait",
										taskId,
										context,
									);
									const settled = await api.waitForTask(
										id as TaskId<"feedback_received" | "timeout" | "cancelled">,
										context,
									);
									projected = {
										status:
											settled.state.outcome.status === "completed"
												? settled.state.outcome.result
												: "cancelled",
									};
								}
							} else if (descriptor.codeModeOutput)
								projected = codeModeToolModelOutput({ output: result });
							else if (descriptor.computerExecutionOutput)
								projected = computerExecutionModelOutput({ output: result });
							else if (descriptor.browserScreenshotOutput)
								projected = browserScreenshotModelOutput({ output: result });
							else if (descriptor.computerReadOutput)
								projected = await computerReadToolModelOutput({
									toolCallId: api.callId,
									input: args,
									output: result,
								});
							const output = nativeToolOutput(projected);
							if (await this["checkNativeToolBudget"]())
								return { ...output, control: { terminate: true } };
							return output;
						} finally {
							releaseResult();
						}
					},
				};
			},
		);
		const ApprovalWaitTask = defineTask<
			{ approvalId: string; expiresAt: number },
			{ phase: "wait"; revision: number },
			boolean
		>({
			name: "tedix.tool-approval",
			version: 1,
			initial: () => ({ phase: "wait", revision: 0 }),
			phases: {
				wait: async (task, runtime, context) => {
					const approval = await this["ctx"].storage.get<ToolApproval>(
						`pi-tool-approval:${task.input.approvalId}`,
					);
					if (!approval) throw new Error("Pi tool approval record missing");
					if (
						approval.status !== "rejected" &&
						Date.now() < task.input.expiresAt
					) {
						// A resumed approval check can inherit the turn's closed pool.
						const status = await withCoreStore(
							this["env"],
							() =>
								nativeToolPolicyApproval(
									this["env"],
									this.state.aigMetadata,
									approval,
								),
							undefined,
							undefined,
							"pi_tool_approval_wait",
							true,
						);
						approval.status =
							status === "pending"
								? "pending"
								: status === "approved"
									? "approved"
									: "rejected";
					}
					if (
						approval.status === "approved" ||
						approval.status === "rejected" ||
						Date.now() >= task.input.expiresAt
					) {
						await runtime.commit(
							() => ({
								status: "terminal",
								outcome: {
									status: "completed",
									result:
										approval.status === "approved" &&
										Date.now() < task.input.expiresAt,
								},
							}),
							context,
						);
						return;
					}
					await runtime.sleepUntil(
						Math.min(Date.now() + 1000, task.input.expiresAt),
						{ phase: "wait", revision: task.state.checkpoint.revision + 1 },
						context,
					);
				},
			},
			abort: async (_task, runtime, context) => {
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: {
							status: "aborted",
							reason: "approval cancelled",
							result: false,
						},
					}),
					context,
				);
			},
		});
		return {
			name: "tedix-conversation",
			tools,
			tasks: [ApprovalWaitTask, RepositoryFeedbackWaitTask],
			hooks: [
				hook(GenerationTask, {
					beforeRequest: async (_request, api, context) => {
						await this["admitResumedNativeTask"](api, context);
						this["assertToolRegistryAvailable"]();
						await (
							await this["parent"]()
						).assertChatTurnActive(this["requireRunId"]());
					},
					afterTools: async () => {
						await this["accounting"].reconcileEffects(this["requireRunId"]());
					},
				}),
				hook(ToolTask, {
					beforeTool: async (call, api, context) => {
						await this["assertFacetRuntimeDispatch"]();
						await this["admitResumedNativeTask"](api, context);
						if (finalReportIsToolFree(this.state.finalReportStop))
							return { block: "Forced final report is tool-free" };
						await this["accounting"].begin(this["requireRunId"]());
						await this["accounting"].restoreAttemptForTool(call.id);
						const descriptor = this.state.toolDescriptors.find(
							(descriptor) => descriptor.name === call.name,
						);
						if (!descriptor)
							return { block: "Tool is outside the admitted parent surface" };
						const decision = await (
							await this["parent"]()
						).facetToolApprovalDecision({
							runId: this["requireRunId"](),
							toolCallId: call.id,
							tool: call.name,
							args: call.arguments,
						});
						if (
							(descriptor.needsApproval && !decision.autoApprove) ||
							decision.critical
						) {
							const approvalId = `${this["requireRunId"]()}:${call.id}`;
							let approval = await this["ctx"].storage.get<ToolApproval>(
								`pi-tool-approval:${approvalId}`,
							);
							if (!approval) {
								approval = {
									approvalId,
									runId: this["requireRunId"](),
									toolCallId: call.id,
									toolName: call.name,
									status: "pending",
									expiresAt: Date.now() + 30 * 60 * 1000,
								};
								await this["ctx"].storage.put(
									`pi-tool-approval:${approvalId}`,
									approval,
								);
								this["publishApproval"]({
									type: "tool-approval-request",
									approvalId,
									toolCallId: call.id,
								});
							}
							const pi = await this.piHarness.pi();
							const known = await api.memo<number>(
								"tedix-approval-wait-task",
								context,
							);
							const taskId =
								known ??
								(await pi.commit(
									(tx) =>
										tx.createTask(
											ApprovalWaitTask,
											{ approvalId, expiresAt: approval!.expiresAt },
											{
												conversationId: api.conversationId,
												ownership: { kind: "task", taskId: api.taskId },
											},
										),
									context,
								));
							const durableTask = await api.memo<number>(
								"tedix-approval-wait-task",
								taskId,
								context,
							);
							const settled = await pi.waitForTask<boolean>(
								durableTask as TaskId<boolean>,
								context,
							);
							if (
								settled.state.outcome.status !== "completed" ||
								!settled.state.outcome.result
							)
								return {
									block: "Tool approval rejected, expired, or cancelled",
								};
						}
						await this["accounting"].beforeToolCall(call.id, call.name);
					},
				}),
				hook(CompactionTask, {
					beforeCompact: async (compaction, api, context) => {
						try {
							await (
								await this["parent"]()
							).assertChatTurnActive(this["requireRunId"]());
							const allowed = await this["ctx"].storage.transaction(
								async (tx) => {
									const key = `pi-compaction-budget:v1:${this["requireRunId"]()}`;
									const budget = (await tx.get<{
										threshold: number[];
										overflow: number[];
									}>(key)) ?? { threshold: [], overflow: [] };
									const lane =
										compaction.reason === "overflow" ? "overflow" : "threshold";
									if (budget[lane].includes(api.taskId)) return true;
									if (budget[lane].length >= (lane === "overflow" ? 2 : 8))
										return false;
									budget[lane].push(api.taskId);
									await tx.put(key, budget);
									return true;
								},
							);
							if (!allowed) return { kind: "decline" as const };
							const view = await (
								await this.nativeConversation()
							).context(context);
							// Preserve model contributions by entry, including assistant/tool-result groups.
							// Pi's token-based tail can contain fewer than 20 rows, so carry any of the
							// protected last 20 rows its chosen prefix would otherwise remove.
							const contributingEntries = compaction.entries.filter((entry) =>
								entry.model?.some((message) => message.role !== "system"),
							);
							const headKey = "pi-protected-head:v1";
							let head = await this["ctx"].storage.get<Message[]>(headKey);
							if (!head) {
								const calls = new Set(
									contributingEntries
										.slice(0, 2)
										.flatMap((entry) => entry.model ?? [])
										.flatMap((message) =>
											message.role === "assistant"
												? message.content
														.filter((block) => block.type === "toolCall")
														.map((block) => block.id)
												: [],
										),
								);
								const protectedEntries = contributingEntries.filter(
									(entry, index) =>
										index < 2 ||
										(entry.model ?? []).some(
											(message) =>
												message.role === "toolResult" &&
												calls.has(message.toolCallId),
										),
								);
								head = protectedEntries.flatMap((entry) => entry.model ?? []);
								await this["ctx"].storage.put(headKey, head);
								await this["ctx"].storage.put(
									"pi-protected-head-ids:v1",
									protectedEntries.map((entry) => entry.id),
								);
							}
							const nativeHead = view.head;
							const priorMarker =
								nativeHead?.kind === "pi.compaction"
									? JSON.stringify(nativeHead.model).match(
											/\[(tedix-compaction:\d+)\]/,
										)?.[1]
									: undefined;
							const priorBridge = priorMarker
								? await this["ctx"].storage.get<{
										tailEntries?: EntryRecord[];
									}>(`pi-compaction-bridge:${priorMarker}`)
								: undefined;
							const priorTail = priorBridge?.tailEntries ?? [];
							const virtualEntries = [
								...priorTail,
								...view.entries.filter(
									(entry) =>
										entry.id !== nativeHead?.id &&
										entry.model?.some((message) => message.role !== "system"),
								),
							];
							const retainFrom =
								selectRetainIndex(
									virtualEntries.map((entry) => ({
										role: entry.model?.some(
											(message) => message.role === "user",
										)
											? "user"
											: "assistant",
										weight: 1,
									})),
									20,
								)?.retainFrom ?? 0;
							const headIds = new Set(
								(await this["ctx"].storage.get<number[]>(
									"pi-protected-head-ids:v1",
								)) ?? [],
							);
							const selected = [
								...contributingEntries.filter(
									(entry) => entry.id === nativeHead?.id,
								),
								...priorTail,
								...contributingEntries.filter(
									(entry) => entry.id !== nativeHead?.id,
								),
							];
							const partition = (tailIds: ReadonlySet<number>) => {
								const tailEntries = selected.filter(
									(entry) => tailIds.has(entry.id) && !headIds.has(entry.id),
								);
								return {
									tailEntries,
									tail: tailEntries.flatMap((entry) => entry.model ?? []),
									middle: selected
										.filter(
											(entry) =>
												!headIds.has(entry.id) && !tailIds.has(entry.id),
										)
										.flatMap((entry) => entry.model ?? []),
								};
							};
							let { tailEntries, tail, middle } = partition(
								new Set(
									virtualEntries.slice(retainFrom).map((entry) => entry.id),
								),
							);
							// The last-20-rows guarantee is by count. After a provider length
							// refusal it must not keep what only a summary can shrink: a short
							// history of large rows, or one long tool turn, would otherwise leave
							// nothing to summarize or no smaller request. Pi's own token-bounded
							// cut then decides what stays verbatim.
							if (
								compaction.reason === "overflow" &&
								(!middle.length ||
									tail.reduce(
										(tokens, message) =>
											tokens + estimateMessageTokens(message),
										0,
									) > KEEP_RECENT_TOKENS)
							)
								({ tailEntries, tail, middle } = partition(new Set()));
							if (!middle.length) return { kind: "decline" as const };
							const summary = await this["summarizeCompaction"](
								middle.map((message) => ({
									role:
										message.role === "user"
											? ("user" as const)
											: ("assistant" as const),
									content: JSON.stringify(message),
								})),
								context,
							);
							if (!summary) return { kind: "decline" as const };
							const marker = `tedix-compaction:${api.taskId}`;
							await this["ctx"].storage.put(`pi-compaction-bridge:${marker}`, {
								head,
								tail,
								tailEntries,
							});
							invalidateReadEvidence();
							// The marker is accepted only from the current native pi.compaction entry.
							return {
								kind: "summary" as const,
								summary: `[${marker}]\n${summary}`,
							};
						} catch (error) {
							console.error("[tedi.pi.compaction]", {
								exception: exceptionTopology(error),
							});
							return { kind: "decline" as const };
						}
					},
				}),
			],
		};
	},
};

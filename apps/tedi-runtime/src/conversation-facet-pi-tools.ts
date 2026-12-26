import {
	defineTask,
	type TaskId,
	type ToolExecutionResult,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
	REPOSITORY_FEEDBACK_WAIT_TOOL,
	repositoryFeedbackWaitOutcome,
	repositoryFeedbackReadIds,
} from "./repository-feedback-wait";
import { assertFacetToolRegistryAvailable } from "./facet-turn-guard";
import { codeModeToolModelOutput } from "./codemode-model-output";
import { computerReadToolModelOutput } from "./computer-read-model-output";
import { computerExecutionModelOutput } from "./computer-execution-model-output";
import { browserScreenshotModelOutput } from "./browser-interaction-program";
import { DelegationBudgetGate } from "./delegation-budget";
import { toolCallDeadline } from "./turn-time-limit";
import type { ConversationFacet } from "./conversation-facet";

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

export function createConversationPiTools(this: ConversationFacet) {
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
					descriptor.name === REPOSITORY_FEEDBACK_WAIT_TOOL ? "safe" : "unsafe",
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
					const reviewWait = descriptor.name === REPOSITORY_FEEDBACK_WAIT_TOOL;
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
								deadlineAt: toolCallDeadline(this.state.delegationBudget),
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
	return { tools, RepositoryFeedbackWaitTask };
}

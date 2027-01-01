import { withCoreStore } from "@tedix/db/core-store/scope";
import { nativeToolPolicyApproval } from "./native-tool-approval";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { selectRetainIndex } from "@tedix/context-core/compaction-boundary";
import { scrubText } from "@tedix/context-core/trace-safety";
import { type Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { KEEP_RECENT_TOKENS } from "./pi-compaction";
import {
	defineTask,
	hook,
	hookTask,
	GenerationTask,
	ToolTask,
	CompactionTask,
	type Extension,
	type TaskId,
	type EntryRecord,
	type AfterToolsDecision,
} from "@earendil-works/pi-durable";
import { invalidateReadEvidence } from "./read-evidence";
import { finalReportIsToolFree } from "./facet-turn-stop";
import type { ConversationFacet } from "./conversation-facet";
import {
	TOOL_APPROVAL_DECISION_KEY,
	ToolApprovalDecided,
	type ToolApproval,
} from "./conversation-facet-approvals";
import { createConversationPiTools } from "./conversation-facet-pi-tools";

const ApprovalStopTask = defineTask<
	null,
	{ phase: "stop" },
	AfterToolsDecision
>({
	name: "tedix.approval-stop",
	version: 1,
	initial: () => ({ phase: "stop" }),
	phases: {
		stop: async (_task, runtime, context) => {
			await runtime.commit(
				() => ({
					status: "terminal",
					outcome: { status: "completed", result: { terminate: true } },
				}),
				context,
			);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(
			() => ({
				status: "terminal",
				outcome: { status: "aborted", reason: "turn cancelled" },
			}),
			context,
		);
	},
});

export const conversationPiExtension = {
	async piExtension(this: ConversationFacet): Promise<Extension> {
		if (this.state.executionRestriction && this.state.toolDescriptors.length)
			throw new Error("Restricted tool registry is not empty");
		const { tools, RepositoryFeedbackWaitTask } =
			createConversationPiTools.call(this);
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
					// A decision signals this task; otherwise it wakes once at expiry.
					await runtime.commit(
						() => ({
							status: "sleeping",
							signals: [ToolApprovalDecided.key(TOOL_APPROVAL_DECISION_KEY)],
							until: task.input.expiresAt,
							checkpoint: {
								phase: "wait",
								revision: task.state.checkpoint.revision + 1,
							},
						}),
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
			tasks: [ApprovalWaitTask, ApprovalStopTask, RepositoryFeedbackWaitTask],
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
						if (this.state.approvalNotice)
							return { tasks: [hookTask(ApprovalStopTask, null)] };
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
						if (this.state.approvalNotice)
							return { block: "Turn stopped for human approval" };
						if (
							(descriptor.needsApproval && !decision.autoApprove) ||
							decision.critical
						) {
							if (this.state.stopForApproval) {
								const command = call.arguments.command;
								const subject =
									call.name === "exec" && typeof command === "string"
										? `Command ${JSON.stringify(scrubText(command))}`
										: `Tool ${call.name}`;
								const notice = `${subject} needs human approval and was not run.`;
								this["setState"]({ ...this.state, approvalNotice: notice });
								return { block: notice };
							}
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
									// Leave time to report when nobody decides.
									expiresAt: Math.min(
										Date.now() + 30 * 60 * 1000,
										this.state.delegationBudget?.deadlineAt ?? Infinity,
									),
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
							) {
								await (
									await this["parent"]()
								).noteRefusedApproval(this["requireRunId"]());
								return {
									block: "Tool approval rejected, expired, or cancelled",
								};
							}
						}
						await this["accounting"].beforeToolCall(call.id, call.name);
					},
					// Pi never sends an interrupted call again; the model must not either
					// before it knows what the first one did.
					afterTool: (call, result) =>
						result.diagnostics?.some(({ code }) => code === "interrupted")
							? {
									...result,
									output: [
										...(result.output ?? []),
										{
											type: "text",
											text: `A restart interrupted ${call.name}. It may have run in full or in part, and it was not sent again. Check its effect before you decide to repeat it.`,
										},
									],
								}
							: undefined,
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
									// A long turn fills its context several times over.
									const scale = this.state.delegationBudget?.closing ? 4 : 1;
									if (
										budget[lane].length >=
										(lane === "overflow" ? 2 : 8) * scale
									)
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

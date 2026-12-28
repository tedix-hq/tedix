import { kernelConversationStartedInKeepWindow } from "@tedix/db/queries/kernel-run-reads";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import { KERNEL_DELEGATE_ENQUEUE_BUDGET_MS } from "../kernel/delegation-enqueue";
import { directDelegationDispatchContent } from "../kernel/delegation-dispatch-staleness";
import { recordHomeDelegationDispatchFailure } from "../kernel/run-store-dispatch-failure";
import {
	errorMessage,
	nowIso,
	predictAgentRunId,
} from "../kernel/runtime-shared";
import { verificationRequirementLines } from "../kernel/delegation-verification";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { stripLocalTerminalContext } from "../kernel/context-history";
import { asyncCompletionAssistantMessageId } from "../kernel/kernel-event-rows";
import {
	type KernelDelegateRunnerOutput,
	kernelDelegateRunner,
} from "./delegation-runners";
import { runWorkstationWorkOrderDispatch } from "./workstation-dispatch";
import type { BaseContext } from "../../context";
import type { ParsedHomeMessageInput } from "./message-input-checks";
import type { MessageRunPreparation } from "./message-run-admission";

export function dispatchMessageWorkstation(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{ scope, routing, message, governance, delegation }: MessageRunPreparation,
	runRowMetadata: Record<string, unknown>,
) {
	const { organizationId, conversationId, runId } = scope;
	const { delegateTarget, userMessageId } = routing;
	const { turnContent } = message;
	const { governancePolicy, workstationDispatchNow } = governance;
	const {
		delegationWorkItemId,
		runtimeMetadata,
		delegationWorkOrder,
		directedKernelRoute,
	} = delegation;
	// ── Certified workstation adapter dispatch for the policy
	// auto-approved attachment (low-risk classification).
	// Run in the background via waitUntil when available (the receipt stays fast and a disconnecting
	// caller cannot cancel delivery), else await. Failure is recorded by
	// the dispatch module through the shared dispatch-failure path; success
	// stamps childRunId + runtimeMetadata.dispatch="workstation-dispatched"
	// so run-set reconciliation supervises the child to completion.
	if (workstationDispatchNow && input.delegateToTediId && delegationWorkOrder) {
		const dispatchWork = runWorkstationWorkOrderDispatch(context, {
			content: turnContent,
			conversationId,
			delegateToTediId: input.delegateToTediId,
			existingMetadata: {
				...runRowMetadata,
				kernelRoute: directedKernelRoute,
				kernelEvidence: null,
			},
			existingRuntimeMetadata: runtimeMetadata,
			organizationId,
			runId,
			trigger: "policy-auto-approval",
			userMessageId,
			workItemId: delegationWorkItemId,
			workOrder: delegationWorkOrder,
		})
			.then(async (result) => {
				if (governancePolicy?.autonomy && delegationWorkItemId) {
					try {
						await recordDelegationFyi(context.db, {
							orgId: organizationId,
							workItemId: delegationWorkItemId,
							at: nowIso(),
							fyi: {
								classId: "delegation:embodied",
								homeRunId: runId,
								childRunId: result.childRunId,
								tediId: input.delegateToTediId!,
								tediName: delegateTarget?.slug ?? "tedi",
								task: turnContent,
								outcome: result.status,
							},
						});
					} catch (error) {
						console.warn(
							"[kernelRuntime] FYI write deferred to terminal reconciliation",
							{ exception: safeExceptionTopology(error) },
						);
					}
				}
				return result;
			})
			.catch((error) => {
				console.warn(
					"[kernelRuntime.enqueueMessage] workstation work order dispatch failed",
					{ exception: safeExceptionTopology(error) },
				);
				return null;
			});
		if (context.waitUntil) {
			context.waitUntil(dispatchWork);
		} else {
			return dispatchWork;
		}
	}
}

async function priorDelegationContext(
	db: BaseContext["db"],
	scope: MessageRunPreparation["scope"],
	delegatedTediId: string,
) {
	const guidance =
		"For a follow-up, keep the latest explicit scope and decision unless the current request changes them. If the intended scope is missing or ambiguous, ask for clarification. Earlier requests are context, not new actions.";
	try {
		const rows = await listKernelRuntimeEvents(db, {
			// A chat younger than the keep window has nothing in the logs
			// partitions or archives; asking them cost about 1.8 s per send.
			mainOnly: await kernelConversationStartedInKeepWindow(db, scope),
			// A permanent chat is older than the window but its newest
			// messages are not; a full recent page ends the read there.
			recentPageFromMain: true,
			organizationId: scope.organizationId,
			conversationId: scope.conversationId,
			delegatedTediId,
			createdBefore: scope.createdAt,
			kinds: ["message.received", "message.completed"],
			order: "desc",
			limit: 12,
		});
		const turns = rows
			.flatMap((row) => {
				const content = row.payload?.content;
				if (!row.runId || typeof content !== "string") return [];
				const operator = row.kind === "message.received";
				if (
					row.messageId !==
					(operator
						? `${row.runId}:input`
						: asyncCompletionAssistantMessageId(row.runId))
				)
					return [];
				const text = operator ? stripLocalTerminalContext(content) : content;
				return [
					{
						role: operator ? "user" : "assistant",
						text: text.length > 2000 ? `${text.slice(0, 2000)}…` : text,
					},
				];
			})
			.slice(0, 6)
			.reverse();
		if (turns.length)
			return `${guidance}\n${wrapUntrustedInput(JSON.stringify(turns), "prior_home_turns")}`;
	} catch (error) {
		console.warn(
			"[kernelRuntime] delegated conversation history unavailable",
			safeExceptionTopology(error),
		);
	}
	return guidance;
}

export async function dispatchMessageDelegate(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{ scope, routing, message, governance, delegation }: MessageRunPreparation,
) {
	const { organizationId, conversationId, runId } = scope;
	const {
		delegateTarget,
		tediChatModelRef,
		isolateDelegation,
		pickedByPerson,
		userMessageId,
		delegateClientRequestId,
		childRunId,
	} = routing;
	const { turnContent, attachments, turnMetadata } = message;
	const { governancePolicy, directExecutionRequirement } = governance;
	const { isAgentRunEndedNotice, delegationWorkItemId } = delegation;
	let delegatedRun: KernelDelegateRunnerOutput | null =
		isolateDelegation && input.delegateToTediId && childRunId
			? {
					childConversationId: "agent:main:main",
					childRunId,
					status: "queued",
				}
			: null;
	if (isolateDelegation && input.delegateToTediId && delegateClientRequestId) {
		const delegatedTediId = input.delegateToTediId;
		// Step 6 — agent contract: when a Work Item tracks this delegation,
		// dispatch the work-item-aware content (the tedi OWNS Work Item {id},
		// must leave durable progress + a proof-backed disposition). Otherwise
		// fall back to the raw turn content. A tedi a person picked gets the
		// message as written; its context rides in the metadata below.
		const verifyCommand = input.verifyCommand?.trim() || null;
		const delegateDispatchContent = delegationWorkItemId
			? directDelegationDispatchContent({
					content: turnContent,
					delegateToTediId: delegatedTediId,
					homeRunId: runId,
					workItemId: delegationWorkItemId,
					verifyCommand,
					pickedByPerson,
				})
			: verifyCommand
				? [
						turnContent,
						"",
						...verificationRequirementLines(verifyCommand),
					].join("\n")
				: turnContent;
		// Picked chats already replay their own tedi session. CLI delegations
		// get an isolated child, so carry just this recipient's Home transcript.
		const priorContext =
			pickedByPerson || isAgentRunEndedNotice
				? ""
				: await priorDelegationContext(context.db, scope, delegatedTediId);
		const delegateWork = withTimeout(
			kernelDelegateRunner({
				context,
				childRunId: delegateClientRequestId,
				content: delegateDispatchContent,
				priorContext,
				delegateToTediId: delegatedTediId,
				attachments,
				// A person signed in to Tedix OS chose this tedi for this
				// message. Agents, API keys and calls through the MCP gateway
				// are not a person picking a tedi in the chat.
				pickedByPerson,
				chatModelRef: tediChatModelRef,
				conversationNotice: isAgentRunEndedNotice,
				metadata: {
					...turnMetadata,
					source: "kernelRuntime.delegate",
					homeConversationId: conversationId,
					homeRunId: runId,
					homeMessageId: userMessageId,
					...(delegationWorkItemId
						? {
								workItemId: delegationWorkItemId,
							}
						: {}),
					executionSurface: directExecutionRequirement.surface,
				},
			}),
			KERNEL_DELEGATE_ENQUEUE_BUDGET_MS,
			"Home delegated child dispatch",
		)
			.then(async (result) => {
				if (governancePolicy?.autonomy && delegationWorkItemId) {
					try {
						await recordDelegationFyi(context.db, {
							orgId: organizationId,
							workItemId: delegationWorkItemId,
							at: nowIso(),
							fyi: {
								classId: "delegation:embodied",
								homeRunId: runId,
								childRunId: result.childRunId,
								tediId: delegatedTediId,
								tediName: delegateTarget?.slug ?? "tedi",
								task: turnContent,
								outcome: result.status,
							},
						});
					} catch (error) {
						console.warn(
							"[kernelRuntime] FYI write deferred to terminal reconciliation",
							{ exception: safeExceptionTopology(error) },
						);
					}
				}
				return result;
			})
			.catch((error) => {
				console.warn(
					"[kernelRuntime.enqueueMessage] delegated child dispatch failed",
					{ exception: safeExceptionTopology(error) },
				);
				return {
					childRunId:
						childRunId ??
						predictAgentRunId({
							clientRequestId: delegateClientRequestId,
							tediId: delegatedTediId,
						}),
					childConversationId: undefined,
					error: errorMessage(error),
					reason: undefined,
					status: "failed" as const,
				} satisfies KernelDelegateRunnerOutput;
			})
			.then(async (result) => {
				if (result.status === "failed") {
					await recordHomeDelegationDispatchFailure(context, {
						childConversationId: result.childConversationId,
						childRunId: result.childRunId,
						conversationId,
						delegatedTediId,
						error: result.error ?? "Delegated child dispatch failed",
						organizationId,
						// Propagate runtime_unavailable so the failure is
						// distinguishable from a generic dispatch failure and callers
						// know not to re-enqueue the same unreachable target.
						reason: result.reason,
						runId,
					});
				}
				return result;
			});
		// Settle the dispatch before answering. `delegateWork` resolves when
		// the child turn is ENQUEUED (async inject), not when it finishes, so
		// this await is bounded by KERNEL_DELEGATE_ENQUEUE_BUDGET_MS — the same
		// posture as every other kernelDelegateRunner call site. Deferring it to
		// waitUntil meant an isolate eviction (a deploy rollout)
		// took the inject, the ledger seed-writes AND the failure recorder with
		// it, while the operator was told the work had been delegated.
		delegatedRun = await delegateWork;
	}
	return delegatedRun;
}

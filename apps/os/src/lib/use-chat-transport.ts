import type {
	EnqueueHomeMessageInput,
	EnqueueHomeMessageOutput,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type { ClientTurnMilestoneName } from "@tedix/chat-transport/client-turn-milestones";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CapnRespondApprovalParams } from "@/capnweb/contract";
import { osApi, osChatMutationApi } from "@/lib/api";
import type { CapnChatActions } from "@/lib/capn-chat-actions";
import { getSharedTransportMetrics } from "@/lib/capn-measurement";
import { CapnNotConnectedError, isOutcomeUnknown } from "@/lib/capn-socket";
import type { ConversationStreamStatus } from "@/lib/conversation-stream";
import {
	armNativeTurn,
	bindNativeTurn,
	finishNativeTurn,
	markNativeTurnMilestone,
	readNativeTurn,
} from "@/lib/native-turn-milestones";
import { setActiveRealtimeConversation } from "@/lib/realtime-connection";
import { uploadChatAttachments } from "./chat-attachment-upload";
import {
	useCapnChat,
	type UseCapnChatOptions,
	type UseCapnChatResult,
} from "./use-capn-chat";
import { buildWidgetLifecycleEvent } from "./widget-lifecycle-event";

export type ChatTransportActions = {
	enqueueMessage(
		input: Pick<
			EnqueueHomeMessageInput,
			| "conversationId"
			| "content"
			| "attachments"
			| "metadata"
			| "modelRef"
			| "delegateToTediId"
			| "startOfferedWorkflow"
		> & { idempotencyKey: string },
	): Promise<EnqueueHomeMessageOutput>;
	steerRun: CapnChatActions["steer"];
	withdrawSteering: CapnChatActions["withdrawSteering"];
	cancelRun(input: { runId: string }): Promise<unknown>;
	respondApproval(input: CapnRespondApprovalParams): Promise<unknown>;
};

type ChatTransportResult = Omit<UseCapnChatResult, "actions"> & {
	actions: ChatTransportActions;
	/** Idempotency keys of sends held until the capability reconnects. */
	heldSendKeys: ReadonlySet<string>;
	/**
	 * Report that a run's durable assistant row is on screen. Only the thread
	 * knows this: `terminal_received` fires when the finalize frame lands, but
	 * the overlay is still what the reader sees until the durable row replaces
	 * it, and the gap between the two is exactly the render latency this
	 * milestone exists to measure. Deduped per run by the correlation store, so
	 * the thread may call it on every commit.
	 */
	recordRendered: (runId: string) => void;
};

/**
 * A Cap'n conversation capability is bound to the conversation that opened it.
 * The synthetic New state has no conversation yet, so it must never reuse a
 * capability from the previously selected thread while React is retiring that
 * lease in a passive effect.
 */
function canUseBoundConversationCapability(
	conversationId: string | null,
	actions: CapnChatActions | null,
): actions is CapnChatActions {
	return conversationId !== null && actions !== null;
}

/**
 * A synthetic new thread has no id to bind into a conversation capability.
 * Its first send is therefore an explicit control-plane bootstrap, not a
 * fallback for a failed Cap'n call. The response supplies the durable id; all
 * subsequent conversation mutations travel through that bound capability.
 */
const NEW_CONVERSATION_ACTIONS: ChatTransportActions = {
	enqueueMessage: (input) =>
		osChatMutationApi.kernelRuntime.enqueueMessage(input),
	steerRun: (input) => osApi.kernelRuntime.steerRun(input),
	withdrawSteering: (runId) =>
		osApi.kernelRuntime.controlRunSteering({ runId, action: "withdraw" }),
	cancelRun: (input) => osApi.kernelRuntime.cancelRun(input),
	respondApproval: (input) =>
		osChatMutationApi.kernelRuntime.respondApproval(input),
};

/**
 * The transport seam: the Cap'n hook serves the overlay contract and the
 * canonical conversation verbs travel only through the `/capn` capability.
 * A disconnected established conversation is a visible unavailable state,
 * never a hidden oRPC retry. Only the synthetic new-thread bootstrap uses the
 * control plane because no conversation capability can exist yet.
 *
 * A send made while the capability is down (a deploy recycling the socket) is
 * HELD, not failed: the call has not left this client, so waiting for the
 * reconnected capability and sending once through it is exactly-once — the
 * same idempotency key, the same transport, no second lane. The thread shows
 * the held bubble as "Reconnecting… will send". After
 * `SEND_RECONNECT_WAIT_MS` without a capability, or when the conversation
 * changes, the send fails as the known not-sent `CapnNotConnectedError`.
 * A send already in flight when the socket dies is different: it may have
 * reached the server, so it stays an explicit unknown outcome for the
 * operator's same-key Retry and is never resent automatically.
 */
export const SEND_RECONNECT_WAIT_MS = 30_000;

type CapabilityWaiter = {
	conversationId: string;
	resolve: (actions: CapnChatActions) => void;
	reject: (error: Error) => void;
};

function enqueueThroughCapability(
	capability: CapnChatActions,
	input: Parameters<ChatTransportActions["enqueueMessage"]>[0],
): Promise<EnqueueHomeMessageOutput> {
	return capability.enqueue(
		{
			content: input.content,
			attachments: input.attachments,
			metadata: input.metadata,
			modelRef: input.modelRef,
			delegateToTediId: input.delegateToTediId,
			startOfferedWorkflow: input.startOfferedWorkflow,
		},
		input.idempotencyKey,
	);
}

export function useChatTransport(
	conversationId: string | null,
	options: UseCapnChatOptions = {},
): ChatTransportResult {
	const metrics =
		options.metrics === undefined
			? getSharedTransportMetrics()
			: options.metrics;
	const metricsRef = useRef(metrics);
	metricsRef.current = metrics;

	const onFrame = options.onFrame;
	const recordNativeMilestone = (
		milestone: ClientTurnMilestoneName,
		runId?: string,
		explicitConversationId?: string,
	) => {
		const correlation = runId
			? milestone === "submitted" || milestone === "acknowledged"
				? readNativeTurn(runId)
				: markNativeTurnMilestone(runId, milestone)
			: null;
		const correlatedConversationId =
			explicitConversationId ?? correlation?.conversationId ?? conversationId;
		if (!correlatedConversationId) return;
		if (runId && !correlation) return;
		const track = osApi.analytics?.trackWidgetLifecycle;
		if (!track) return;
		void track({
			events: [
				buildWidgetLifecycleEvent({
					event: "client_turn_milestone",
					eventId: crypto.randomUUID(),
					surface: "native_os",
					milestone,
					conversationId: correlatedConversationId,
					runId,
					traceId: runId,
					durationMs: correlation ? Date.now() - correlation.startedAt : 0,
				}),
			],
		}).catch(() => {});
		// `rendered`, not `terminal_received`, ends the CLIENT turn: the reader is
		// still looking at the streaming overlay until the durable row lands, and
		// retiring the correlation at the finalize frame would drop the very
		// milestone that measures that gap. `failed` still ends it — nothing
		// renders after a failure. A turn abandoned before its row renders is
		// reclaimed by the correlation store's capacity bound.
		if ((milestone === "rendered" || milestone === "failed") && runId) {
			finishNativeTurn(runId);
		}
	};
	const instrumented: UseCapnChatOptions = {
		...options,
		metrics,
		onFrame: (event, source) => {
			const record = metricsRef.current;
			if (source === "live") {
				record?.recordEventId("capn", event.id);
				// The runtime's first progress signal, which normally precedes any
				// assistant text. `markNativeTurnMilestone` already dedupes per run,
				// so later phase transitions do not re-emit.
				if (event.kind === "message.phase" && typeof event.runId === "string") {
					recordNativeMilestone("first_phase", event.runId);
				}
				if (event.kind === "message.delta" && typeof event.runId === "string") {
					record?.markFirstAssistantDelta("capn", event.runId);
					recordNativeMilestone("first_text", event.runId);
				}
				if (
					(event.kind === "message.completed" ||
						event.kind === "run.completed") &&
					typeof event.runId === "string"
				) {
					recordNativeMilestone("terminal_received", event.runId);
				}
				if (
					(event.kind === "run.failed" || event.kind === "run.canceled") &&
					typeof event.runId === "string"
				) {
					recordNativeMilestone("failed", event.runId);
				}
			}
			onFrame?.(event, source);
		},
	};

	// Publish the conversation Home is working in. Surfaces with no capability
	// of their own (Activity, approvals, run state) join THIS stream through the
	// manager's ref-count rather than opening a second one.
	useEffect(() => {
		if (conversationId === null) return;
		setActiveRealtimeConversation(conversationId);
	}, [conversationId]);

	const capn = useCapnChat(conversationId, instrumented);

	// Reconnect-recovery measurement from status transitions.
	const previousStatusRef = useRef<ConversationStreamStatus>("idle");
	useEffect(() => {
		const previous = previousStatusRef.current;
		previousStatusRef.current = capn.status;
		const record = metricsRef.current;
		if (record === null) return;
		if (capn.status === "reconnecting" && previous !== "reconnecting") {
			record.markDisconnected("capn");
			recordNativeMilestone("reconnect_started");
		}
		if (capn.status === "open" && previous === "reconnecting") {
			record.markReconnected("capn");
			recordNativeMilestone("reconnect_recovered");
		}
	}, [capn.status]);

	const capnActions = capn.actions;
	// Sends held while the session is not open. The machine hands out its
	// capability before the socket opens and throws the known not-sent
	// `CapnNotConnectedError` until it does, so a held send waits for `open`
	// on the SAME conversation and is rejected when the conversation changes.
	const waitersRef = useRef(new Set<CapabilityWaiter>());
	const liveRef = useRef({
		conversationId,
		status: capn.status,
		actions: capnActions,
	});
	liveRef.current = {
		conversationId,
		status: capn.status,
		actions: capnActions,
	};
	useEffect(() => {
		if (
			capn.status !== "open" ||
			capnActions === null ||
			conversationId === null
		) {
			return;
		}
		for (const waiter of waitersRef.current) {
			if (waiter.conversationId !== conversationId) continue;
			waitersRef.current.delete(waiter);
			waiter.resolve(capnActions);
		}
	}, [capn.status, capnActions, conversationId]);
	useEffect(() => {
		const waiters = waitersRef.current;
		return () => {
			for (const waiter of waiters) waiter.reject(new CapnNotConnectedError());
			waiters.clear();
		};
	}, [conversationId]);
	const timerOptionsRef = useRef(options);
	timerOptionsRef.current = options;
	const [heldSendKeys, setHeldSendKeys] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const setHeld = (idempotencyKey: string, held: boolean) =>
		setHeldSendKeys((previous) => {
			if (previous.has(idempotencyKey) === held) return previous;
			const next = new Set(previous);
			if (held) next.add(idempotencyKey);
			else next.delete(idempotencyKey);
			return next;
		});
	const waitForCapability = (
		boundConversationId: string,
		idempotencyKey: string,
	): Promise<CapnChatActions> =>
		new Promise<CapnChatActions>((resolve, reject) => {
			const live = liveRef.current;
			if (live.conversationId !== boundConversationId) {
				reject(new CapnNotConnectedError());
				return;
			}
			if (live.status === "open" && live.actions !== null) {
				resolve(live.actions);
				return;
			}
			const setTimer = timerOptionsRef.current.setTimeoutFn ?? setTimeout;
			const clearTimer =
				timerOptionsRef.current.clearTimeoutFn ??
				((handle: unknown) =>
					clearTimeout(handle as ReturnType<typeof setTimeout>));
			const waiter: CapabilityWaiter = {
				conversationId: boundConversationId,
				resolve: (actions) => {
					clearTimer(timer);
					resolve(actions);
				},
				reject: (error) => {
					clearTimer(timer);
					reject(error);
				},
			};
			const timer = setTimer(() => {
				waitersRef.current.delete(waiter);
				reject(new CapnNotConnectedError());
			}, SEND_RECONNECT_WAIT_MS);
			waitersRef.current.add(waiter);
			setHeld(idempotencyKey, true);
		}).finally(() => setHeld(idempotencyKey, false));
	const actions = useMemo<ChatTransportActions>(() => {
		const base: ChatTransportActions =
			conversationId === null
				? NEW_CONVERSATION_ACTIONS
				: canUseBoundConversationCapability(conversationId, capnActions)
					? {
							enqueueMessage: async (input) => {
								try {
									return await enqueueThroughCapability(capnActions, input);
								} catch (error) {
									// Known not-sent: hold it for the reopened session.
									if (!(error instanceof CapnNotConnectedError)) throw error;
									return enqueueThroughCapability(
										await waitForCapability(
											conversationId,
											input.idempotencyKey,
										),
										input,
									);
								}
							},
							steerRun: (input) => capnActions.steer(input),
							withdrawSteering: (runId) => capnActions.withdrawSteering(runId),
							cancelRun: (input) => capnActions.cancel(input.runId),
							// Approval is a durable control-plane mutation, not a realtime
							// transport concern. Send it directly so a connected-but-stalled
							// Cap'n session cannot strand the visible approval card.
							respondApproval: NEW_CONVERSATION_ACTIONS.respondApproval,
						}
					: {
							enqueueMessage: async (input) =>
								enqueueThroughCapability(
									await waitForCapability(conversationId, input.idempotencyKey),
									input,
								),
							steerRun: async () => {
								throw new CapnNotConnectedError();
							},
							withdrawSteering: async () => {
								throw new CapnNotConnectedError();
							},
							cancelRun: async () => {
								throw new CapnNotConnectedError();
							},
							respondApproval: NEW_CONVERSATION_ACTIONS.respondApproval,
						};
		return {
			...base,
			enqueueMessage: async (input) => {
				const record = metricsRef.current;
				armNativeTurn(input.idempotencyKey, input.conversationId);
				record?.markEnqueued("capn", input.idempotencyKey);
				recordNativeMilestone(
					"submitted",
					input.idempotencyKey,
					input.conversationId,
				);
				try {
					const attachments = await uploadChatAttachments(
						input.attachments,
						(attachment) =>
							osApi.kernelRuntime.uploadAttachment({
								...attachment,
								type: attachment.type === "image" ? "image" : "file",
							}),
					);
					const output = await base.enqueueMessage({ ...input, attachments });
					bindNativeTurn(input.idempotencyKey, output.conversationId);
					// The optimistic user bubble renders synchronously from this
					// response — settle time bounds send-to-visible.
					record?.markVisible("capn", input.idempotencyKey);
					recordNativeMilestone(
						"acknowledged",
						input.idempotencyKey,
						output.conversationId,
					);
					return output;
				} catch (error) {
					recordNativeMilestone("failed", input.idempotencyKey);
					if (isOutcomeUnknown(error)) {
						record?.recordUnknownOutcome("capn", input.idempotencyKey);
					}
					throw error;
				}
			},
		};
	}, [capnActions, conversationId]);

	return {
		supported: capn.supported,
		status: capn.status,
		overlays: capn.overlays,
		actions,
		heldSendKeys,
		recordRendered: (runId: string) => {
			recordNativeMilestone("rendered", runId);
		},
	};
}

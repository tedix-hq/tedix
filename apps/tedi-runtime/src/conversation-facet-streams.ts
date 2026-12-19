import { withCoreStore } from "@tedix/db/core-store/scope";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Message } from "@earendil-works/pi-ai";
import {
	createPiEventProjection,
	piViewShowsSettlement,
} from "./pi-event-projection";
import type { PiContext } from "./pi-types";
import type { ConversationFacet } from "./conversation-facet";
import type {
	ConfiguredConversationTurn,
	PendingFacetSubmission,
} from "./conversation-facet-configuration";
import type { ConversationFacetTurnResult } from "./conversation-facet-state";

export const conversationStreams = {
	/**
	 * Stream UI frames from one native conversation watch. `drain` resolves once
	 * the watch delivered a settled submission, so every frame before it was sent.
	 */
	async streamNativeFrames(
		this: ConversationFacet,
		send: (frame: unknown) => void,
	) {
		const projection = createPiEventProjection((entry) =>
			this.projectDisplayMessage(entry),
		);
		const watch = await this.nativeWatch();
		let view = watch.value;
		let advanced: Set<() => void> = new Set();
		for (const frame of projection(view))
			send({ kind: "chunk", body: JSON.stringify(frame) });
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			view = call.value;
			for (const frame of projection(view)) {
				send({ kind: "chunk", body: JSON.stringify(frame) });
				if (frame.type === "text-delta")
					send({ kind: "delta", text: frame.delta });
			}
			const waiters = advanced;
			advanced = new Set();
			for (const resolve of waiters) resolve();
		});
		const ended = watch.closed.then((end) => {
			throw new Error(`Pi conversation watch ended: ${end.kind}`);
		});
		ended.catch(() => {});
		const storage = await this.piHarness.storage();
		return {
			stop: () => watch.stop(),
			drain: async (requestId: string, optional = false) => {
				for (;;) {
					const next = new Promise<void>((resolve) => advanced.add(resolve));
					const stored = await storage.submissionByRequest(
						view.conversation.id,
						requestId,
						BACKGROUND_CONTEXT,
					);
					if ((optional && !stored) || piViewShowsSettlement(view, stored))
						return;
					await Promise.race([next, ended]);
				}
			},
		};
	},

	async streamConfiguredConversationTurn(
		this: ConversationFacet,
		input: ConfiguredConversationTurn,
	): Promise<ReadableStream<Uint8Array>> {
		return withCoreStore(
			this["env"],
			async () => {
				const encoder = new TextEncoder();
				let cancelled = false;
				let executing = false;
				return new ReadableStream({
					start: (controller) => {
						const task = (async () => {
							await this["configuredTurnGate"].run(async () => {
								let stopEvents: (() => Promise<unknown>) | undefined;
								const approvalSink = (frame: Record<string, unknown>) =>
									send({ kind: "chunk", body: JSON.stringify(frame) });
								let drained: (() => Promise<void>) | undefined;
								let reportDrained: (() => Promise<void>) | undefined;
								const send = (frame: unknown) => {
									if (!cancelled)
										controller.enqueue(
											encoder.encode(JSON.stringify(frame) + "\n"),
										);
								};
								try {
									if (cancelled) return;
									const { result } = await this["executeConfiguredTurn"](
										input,
										async (submissionId) => {
											if (cancelled)
												throw new Error(
													"Pi stream cancelled before submission",
												);
											executing = true;
											this["approvalSinks"].add(approvalSink);
											// Observe every frame through the exact durable terminal submission.
											// A watch stop discards pending values, so stopping alone is not a drain.
											const frames = await this["streamNativeFrames"](send);
											stopEvents = frames.stop;
											drained = () => frames.drain(submissionId);
											reportDrained = () =>
												frames.drain(`${submissionId}:final-report`, true);
											for (const approval of await this.pendingToolApprovals())
												approvalSink({
													type: "tool-approval-request",
													approvalId: approval.approvalId,
													toolCallId: approval.toolCallId,
												});
										},
									);
									await drained?.();
									// A settled stop can reuse an answer or skip the closing report.
									if (result.stopReason) await reportDrained?.();
									await stopEvents?.();
									stopEvents = undefined;
									send({
										kind: "done",
										requestId: result.requestId,
										text: result.assistantText,
										turnCount: result.turnCount,
										turnMs: result.turnMs,
										...(result.usage ? { usage: result.usage } : {}),
										...(result.stopReason
											? { stopReason: result.stopReason }
											: {}),
										...(result.budgetName
											? { budgetName: result.budgetName }
											: {}),
									});
								} catch (error) {
									send({
										kind: "error",
										message:
											error instanceof Error ? error.message : String(error),
									});
								} finally {
									await stopEvents?.();
									this["approvalSinks"].delete(approvalSink);
									executing = false;
									if (!cancelled) controller.close();
								}
							});
						})();
						this["ctx"].waitUntil(task);
					},
					cancel: async () => {
						cancelled = true;
						if (executing) await this.cancelPiTurn();
					},
				});
			},
			(promise) => this["ctx"].waitUntil(promise),
		);
	},

	/** Reattach to an existing owned operation; never submits/reconfigures a new turn. */
	async resumeConfiguredConversationTurn(
		this: ConversationFacet,
		submissionId?: string,
	): Promise<ReadableStream<Uint8Array> | null> {
		return withCoreStore(
			this["env"],
			async () => {
				const pending = await this["ctx"].storage.get<PendingFacetSubmission>(
					"pi-facet-pending-submission",
				);
				if (!pending || (submissionId && pending.submissionId !== submissionId))
					return null;
				if (pending.configuration.runId !== this.state.runId)
					throw new Error("Pi resume lost its authenticated run configuration");
				const encoder = new TextEncoder();
				let cancelled = false;

				return new ReadableStream({
					start: (controller) => {
						const task = (async () => {
							const send = (frame: unknown) => {
								if (!cancelled)
									controller.enqueue(
										encoder.encode(JSON.stringify(frame) + "\n"),
									);
							};
							const approvalSink = (frame: Record<string, unknown>) =>
								send({ kind: "chunk", body: JSON.stringify(frame) });
							this["approvalSinks"].add(approvalSink);
							const frames = await this["streamNativeFrames"](send);
							try {
								for (const approval of await this.pendingToolApprovals())
									send({
										kind: "chunk",
										body: JSON.stringify({
											type: "tool-approval-request",
											approvalId: approval.approvalId,
											toolCallId: approval.toolCallId,
										}),
									});
								const completed = await this["configuredTurnGate"].run(
									async () => {
										const cached = await this["ctx"].storage.get<{
											priorTurnCount: number;
											result: ConversationFacetTurnResult;
										}>(`facet-submission-result:${pending.submissionId}`);
										if (cached) return cached;
										const active = await this[
											"ctx"
										].storage.get<PendingFacetSubmission>(
											"pi-facet-pending-submission",
										);
										if (active?.submissionId !== pending.submissionId)
											throw new Error(
												"Resumed Pi submission receipt is missing",
											);
										return {
											priorTurnCount: pending.priorTurnCount,
											result:
												await this["runSubmittedConversationTurn"](active),
										};
									},
								);
								await frames.drain(pending.submissionId);
								if (completed.result.stopReason)
									await frames.drain(
										`${pending.submissionId}:final-report`,
										true,
									);
								await frames.stop();
								const result = completed.result;
								send({
									kind: "done",
									requestId: result.requestId,
									text: result.assistantText,
									turnCount: result.turnCount,
									turnMs: result.turnMs,
									...(result.usage ? { usage: result.usage } : {}),
									...(result.stopReason
										? { stopReason: result.stopReason }
										: {}),
									...(result.budgetName
										? { budgetName: result.budgetName }
										: {}),
								});
							} catch (error) {
								send({
									kind: "error",
									message:
										error instanceof Error ? error.message : String(error),
								});
							} finally {
								await frames.stop();
								this["approvalSinks"].delete(approvalSink);
								if (!cancelled) controller.close();
							}
						})();
						this["ctx"].waitUntil(task);
					},
					cancel: async () => {
						cancelled = true;
						const active = await this[
							"ctx"
						].storage.get<PendingFacetSubmission>(
							"pi-facet-pending-submission",
						);
						if (active?.submissionId === pending.submissionId)
							await this.cancelPiTurn();
					},
				});
			},
			(promise) => this["ctx"].waitUntil(promise),
		);
	},

	async compactedModelMessages(
		this: ConversationFacet,
		messages: readonly Message[],
	): Promise<readonly Message[]> {
		const context: PiContext = BACKGROUND_CONTEXT;
		const view = await (await this.nativeConversation()).context(context);
		const nativeHead = view.head;
		if (!nativeHead || nativeHead.kind !== "pi.compaction") return messages;
		const summaryMessage = nativeHead.model?.[0];
		if (!summaryMessage || summaryMessage.role !== "user")
			throw new Error("Native compaction has no summary contribution");
		const content =
			typeof summaryMessage.content === "string"
				? summaryMessage.content
				: summaryMessage.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("");
		const marker = content.match(/\[(tedix-compaction:\d+)\]/)?.[1];
		if (!marker)
			throw new Error("Native compaction lacks protected-role bridge");
		const bridge = await this["ctx"].storage.get<{
			head: Message[];
			tail: Message[];
		}>(`pi-compaction-bridge:${marker}`);
		if (!bridge)
			throw new Error("Native compaction protected-role bridge missing");
		// Serialize the summary once, and only user messages, so a round does
		// not stringify every tool result and image in the context twice.
		const summary = JSON.stringify(summaryMessage);
		const index = messages.findIndex(
			(message) =>
				message.role === "user" && JSON.stringify(message) === summary,
		);
		if (index < 0)
			throw new Error("Native summary is absent from dispatch context");
		return [
			...messages.slice(0, index),
			...bridge.head,
			messages[index]!,
			...bridge.tail,
			...messages.slice(index + 1),
		];
	},
};

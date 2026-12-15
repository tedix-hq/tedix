import { call } from "@orpc/server";
import {
	InteractionWaitCursorSchema,
	WorkItemWaitCursorSchema,
} from "@tedix/api-contract/schemas/work-wait";
import { readWorkWaitPage } from "@tedix/db/queries/work-items/wait";
import { createError, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { subscribeToChangeSignal } from "../../../services/work-change-signal";
import { assertWorkItemAccess, authOs } from "./policy-helpers";

const readerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Work waits verify organization access; request waits reuse the canonical participant-checked readers",
		},
		"mcp:work.read",
	),
);

export const waitProcedure = readerOs.wait.handler(
	async ({ input, context, signal }) => {
		const workCursor =
			input.cursor && "workItemId" in input.cursor ? input.cursor : undefined;
		const requestCursor =
			input.cursor && "interactionId" in input.cursor
				? input.cursor
				: undefined;
		if (
			input.id
				? input.cursor && (!workCursor || workCursor.workItemId !== input.id)
				: input.cursor &&
					(!requestCursor ||
						requestCursor.interactionId !== input.interactionId)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Wait cursor belongs to another target",
			);
		if (
			workCursor?.interaction &&
			workCursor.interaction.id !== input.interactionId
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Wait cursor belongs to another Interaction",
			);
		const deadline = Date.now() + input.timeoutMs;
		let cursor = input.cursor;
		// Access is checked once: the item cannot change hands within one wait.
		const item = input.id
			? await assertWorkItemAccess(context, input.id)
			: undefined;
		// A Work Item wait subscribes before its first read and then sleeps
		// until a writer announces the item, so an idle wait reads every 10 s. The
		// database client goes idle meanwhile and drops its connection.
		// Request waits, and any wait whose object cannot be reached, poll with
		// back-off instead.
		let subscription = item
			? await subscribeToChangeSignal(context.env, {
					orgId: item.orgId,
					workItemId: item.id,
				})
			: null;
		let pollMs = WAIT_POLL_INITIAL_MS;
		try {
			while (true) {
				signal?.throwIfAborted();
				const page = item
					? await (async () => {
							return readWorkWaitPage(context.db, {
								orgId: item.orgId,
								workItemId: item.id,
								interactionId: input.interactionId,
								cursor: cursor
									? WorkItemWaitCursorSchema.parse(cursor)
									: undefined,
							});
						})()
					: await (async () => {
							// Reuse the participant checks, tenant scope and delivery policy of reads.
							const [{ getProcedure }, { listUndeliveredProcedure }] =
								await Promise.all([
									import("../work-interactions"),
									import("../work-interactions-inbox"),
								]);
							const detail = await call(
								getProcedure,
								{ requestId: input.interactionId! },
								{ context },
							);
							const prior = cursor
								? InteractionWaitCursorSchema.parse(cursor)
								: undefined;
							const sessionId = detail.request.metadata?.sessionId;
							const answers =
								typeof sessionId === "string"
									? await call(
											listUndeliveredProcedure,
											{ sessionId, limit: 50 },
											{ context },
										)
									: { data: [] };
							const next = {
								interactionId: detail.request.id,
								version: detail.request.version,
								state: detail.effectiveState,
								draftId: detail.latestDraft?.id ?? null,
							};
							const changed = prior
								? JSON.stringify(prior) !== JSON.stringify(next)
								: next.state !== "open" || next.draftId !== null;
							return {
								cursor: next,
								changes: [
									...(changed
										? [
												{
													kind: "event" as const,
													id: next.interactionId,
													type: `interaction.${next.state}`,
												},
											]
										: []),
									...answers.data
										.filter((answer) => answer.requestId === next.interactionId)
										.map((answer) => ({
											kind: "response" as const,
											id: answer.responseId,
											type: "answer",
										})),
								],
							};
						})();
				cursor = page.cursor;
				if (page.changes.length) return { reason: "changed" as const, ...page };
				const remaining = deadline - Date.now();
				if (remaining <= 0) return { reason: "timeout" as const, ...page };
				if (subscription && item) {
					// Workers other than this one do not announce yet, so a quiet
					// sleep ends in a read after WAIT_SIGNAL_MAX_MS. A watched request
					// can change state, or expire, without a Work event, so it keeps
					// the poll interval as its bound.
					const wake = await subscription.next(
						Math.min(
							remaining,
							input.interactionId ? WAIT_POLL_MAX_MS : WAIT_SIGNAL_MAX_MS,
						),
						signal,
					);
					if (wake === "closed") {
						subscription.close();
						subscription = await subscribeToChangeSignal(context.env, {
							orgId: item.orgId,
							workItemId: item.id,
						});
					} else if (wake === "timeout" && Date.now() >= deadline)
						// The caller's next wait reads first, so a closing read here
						// would only repeat it.
						return { reason: "timeout" as const, ...page };
					continue;
				}
				await new Promise<void>((resolve, reject) => {
					const abort = () => {
						clearTimeout(timer);
						reject(signal?.reason);
					};
					const timer = setTimeout(
						() => {
							signal?.removeEventListener("abort", abort);
							resolve();
						},
						Math.min(pollMs, remaining),
					);
					signal?.addEventListener("abort", abort, { once: true });
					if (signal?.aborted) abort();
				});
				pollMs = Math.min(pollMs * 2, WAIT_POLL_MAX_MS);
			}
		} finally {
			subscription?.close();
		}
	},
);

const WAIT_POLL_INITIAL_MS = 1_000;
const WAIT_POLL_MAX_MS = 5_000;
/** Longest a subscribed wait sleeps without a wake before it reads anyway. */
const WAIT_SIGNAL_MAX_MS = 10_000;

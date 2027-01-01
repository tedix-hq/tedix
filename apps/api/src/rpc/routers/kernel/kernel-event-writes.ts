/**
 * Kernel — runtime event writes: insert `kernel_runtime_events` rows, settle a
 * turn in one batch, and run the post-insert write-through (conversation
 * index, web push, workspace summary). This module must NOT import
 * kernel-runtime.ts (the router imports it; a value import back would create
 * a cycle).
 */

import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import {
	insertKernelRuntimeEventIfAbsent,
	KernelRuntimeEventConflictError,
} from "@tedix/db/queries/kernel-runtime-events/writes";
import { type KernelRuntimeEvent as KernelRuntimeEventRow } from "@tedix/db/schema/runtime-event-ledgers";
import type { TransitionKernelRuntimeRunStatusParams } from "@tedix/db/queries/kernel-run-updates";
import { settleKernelRuntimeTurn } from "@tedix/db/queries/kernel-run-turns";
import { publishOsWorkspaceSummaryForKernelEvent } from "../../../services/workspace-summaries";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { chatWorkspaceId } from "./conversation-ids";
import { applyKernelConversationEvent } from "./conversation-index-writes";
import {
	buildKernelRuntimeEventRow,
	type KernelRuntimeEventInsertInput,
	normalizeHomeEvent,
} from "./kernel-event-rows";

async function notifyPersistedPush(
	context: BaseContext,
	row: KernelRuntimeEventRow,
) {
	// A directed Home wake first records a dispatch acknowledgment. Its
	// completed reply is written by delegated-run reconciliation.
	const delegatedReply =
		row.kind === "message.completed" &&
		row.runtimeMetadata?.source === "kernelRuntime.delegationCompletion";
	if (
		!delegatedReply &&
		row.kind !== "approval.requested" &&
		row.kind !== "run.completed"
	)
		return;
	const work = import("../../../services/web-push")
		.then(({ deliverWebPush }) => deliverWebPush(context, row))
		.catch(() => {
			console.warn("web_push_unavailable");
		});
	if (context.waitUntil) context.waitUntil(work);
	else await work;
}

/** Show a run's reply in the chat it was asked in; see `asked-chat.ts`. */
export async function showReplyInAskedChat(
	context: BaseContext,
	row: KernelRuntimeEventRow,
) {
	if (row.kind !== "message.completed" || !chatWorkspaceId(row.conversationId))
		return;
	const { showInAskedChat } = await import("../../../services/asked-chat");
	await showInAskedChat(context, row);
}

/**
 * Finish a persisted event: write-through to the durable Home conversation
 * index only on a REAL insert (an idempotent replay returns the existing row
 * and must not double-count). Fail-soft inside; no-op for kinds the projection
 * does not track.
 */
export async function finishPersistedKernelRuntimeEvent(
	context: BaseContext,
	persisted: { row: KernelRuntimeEventRow; inserted: boolean },
): Promise<{ event: KernelRuntimeEvent; inserted: boolean }> {
	if (persisted.inserted) {
		await applyKernelConversationEvent(context.db, persisted.row);
		await showReplyInAskedChat(context, persisted.row);
		await notifyPersistedPush(context, persisted.row);
		await publishOsWorkspaceSummaryForKernelEvent(
			context,
			context.db,
			persisted.row,
		);
	}
	return {
		event: normalizeHomeEvent(persisted.row),
		inserted: persisted.inserted,
	};
}

export async function insertKernelRuntimeEventWithStatus(
	context: BaseContext,
	input: KernelRuntimeEventInsertInput,
): Promise<{ event: KernelRuntimeEvent; inserted: boolean }> {
	let inserted;
	try {
		inserted = await insertKernelRuntimeEventIfAbsent(
			context.db,
			buildKernelRuntimeEventRow(context, input),
		);
	} catch (error) {
		if (error instanceof KernelRuntimeEventConflictError)
			throw createError(
				ErrorCodes.CONFLICT,
				"Kernel runtime event conflicts with immutable causal identity",
			);
		throw error;
	}
	if (inserted.row)
		return finishPersistedKernelRuntimeEvent(context, {
			row: inserted.row,
			inserted: inserted.inserted,
		});
	throw createError(
		ErrorCodes.INTERNAL_SERVER_ERROR,
		"kernel runtime event insert was ignored and no existing event was found",
	);
}

/** Input of {@link persistKernelTurnSettlement}. */
export interface KernelTurnSettlementInput {
	/** Hold the derived index after settlement; await it when no holder exists. */
	holdAfterSettle?: (work: Promise<void>) => void;
	approvalReceipt?: import("@tedix/db/queries/approval-simulations").RecordApprovalExecutionReceiptParams;
	run: TransitionKernelRuntimeRunStatusParams;
	/** `message.completed` first, the terminal receipt second. */
	events: readonly [
		assistant: KernelRuntimeEventInsertInput,
		terminal: KernelRuntimeEventInsertInput,
	];
}

/**
 * Land a turn's terminal run patch, its `message.completed` row and its
 * terminal receipt in one D1 batch (`settleKernelRuntimeTurn`), then run the
 * conversation-index write-through for each freshly inserted row, held after
 * settlement when the caller supplies a holder. Same durability and
 * idempotency as three sequential
 * {@link insertKernelRuntimeEvent} / `transitionKernelRuntimeRunStatus`
 * calls, with one primary round trip instead of three.
 */
export async function persistKernelTurnSettlement(
	context: BaseContext,
	input: KernelTurnSettlementInput,
): Promise<{
	runTransitioned: boolean;
	assistantEvent: KernelRuntimeEvent;
	terminalEvent: KernelRuntimeEvent;
}> {
	const settled = await settleKernelRuntimeTurn(context.db, {
		approvalReceipt: input.approvalReceipt,
		run: input.run,
		events: input.events.map((event) =>
			buildKernelRuntimeEventRow(context, event),
		),
	});
	const [assistant, terminal] = settled.events;
	if (!assistant || !terminal)
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"kernel turn settlement batch returned fewer events than it wrote",
		);
	// The canonical transcript and receipt are durable. Keep the rebuildable
	// conversation index alive without making the final answer wait for it.
	const projection = Promise.all(
		[assistant, terminal]
			.filter((event) => event.inserted)
			.map(async (event) => {
				await applyKernelConversationEvent(context.db, event.row);
				await showReplyInAskedChat(context, event.row);
				await notifyPersistedPush(context, event.row);
				await publishOsWorkspaceSummaryForKernelEvent(
					context,
					context.db,
					event.row,
				);
			}),
	).then(() => undefined);
	if (input.holdAfterSettle) input.holdAfterSettle(projection);
	else await projection;
	return {
		runTransitioned: settled.runTransitioned,
		assistantEvent: normalizeHomeEvent(assistant.row),
		terminalEvent: normalizeHomeEvent(terminal.row),
	};
}

export async function insertKernelRuntimeEvent(
	context: BaseContext,
	input: KernelRuntimeEventInsertInput,
): Promise<KernelRuntimeEvent> {
	return (await insertKernelRuntimeEventWithStatus(context, input)).event;
}

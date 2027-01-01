/**
 * Kernel — durable run/event store. Turn-start persistence and orphan-sweep
 * failure propagation over the `kernel_runtime_runs`/`kernel_runtime_events`
 * D1 rows. Row builders and writes live in kernel-event-rows.ts,
 * kernel-event-writes.ts, kernel-run-rows.ts and run-store-dispatch-failure.ts.
 * This module must NOT import kernel-runtime.ts (the router imports this
 * module; a value import back would create a cycle).
 */

import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import { KernelRuntimeEventConflictError } from "@tedix/db/queries/kernel-runtime-events/writes";
import { type KernelRuntimeEvent as KernelRuntimeEventRow } from "@tedix/db/schema/runtime-event-ledgers";
import { findKernelRuntimeRunByChild } from "@tedix/db/queries/kernel-run-reads";
import { openKernelRuntimeTurn } from "@tedix/db/queries/kernel-run-turns";
import { kernelFirstAttemptBatch } from "../../../kernel/runtime-submission-bridge";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { kernelConversationMessageParams } from "./conversation-index-writes";
import { resolveKernelConversationOrigin } from "./conversation-origin";
import {
	buildKernelRuntimeEventRow,
	normalizeHomeEvent,
} from "./kernel-event-rows";
import { finishPersistedKernelRuntimeEvent } from "./kernel-event-writes";
import {
	admitKernelRunSubmission,
	buildKernelRuntimeRunRow,
	type KernelTurnStartInput,
	platformWakeRecipient,
} from "./kernel-run-rows";
import { recordHomeDelegationDispatchFailure } from "./run-store-dispatch-failure";
import { nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";
import { runAskedChat, showInAskedChat } from "../../../services/asked-chat";

export async function persistKernelTurnStart(
	context: BaseContext,
	input: KernelTurnStartInput,
): Promise<{
	receivedEvent: KernelRuntimeEvent;
	startedEvent: KernelRuntimeEvent;
	inserted: boolean;
}> {
	const received = buildKernelRuntimeEventRow(context, input.events[0]);
	const started = buildKernelRuntimeEventRow(context, {
		...input.events[1],
		causeEventId:
			input.priorCause === undefined ? received.id : input.priorCause,
	});
	const personStarted =
		context.authType === "user" &&
		!!context.userId &&
		resolveKernelConversationOrigin(context) === "human";
	const run = buildKernelRuntimeRunRow({
		...input.run,
		metadata: {
			...input.run.metadata,
			...(context.ownerHostSessionId
				? { ownerHostSessionId: context.ownerHostSessionId }
				: {}),
			pushRecipient: personStarted
				? {
						descopeUserId: context.descopeUserId ?? context.user?.sub ?? null,
						personStarted: true,
					}
				: await platformWakeRecipient(context, input),
		},
	});
	// The projection reads only the fields the insert value shares with the
	// stored row.
	const conversation =
		input.priorCause === undefined
			? kernelConversationMessageParams(received as KernelRuntimeEventRow)
			: null;
	// A freshly admitted submission opens its first attempt inside the batch,
	// so nothing but the index write-through stands between the run row landing
	// and the KernelDO call; a re-sent run takes the separate admit below.
	const submission = input.submission
		? kernelFirstAttemptBatch({
				runId: input.run.id,
				organizationId: input.run.organizationId,
				conversationId: input.run.conversationId,
				createdAt: input.run.createdAt,
				admitted: input.submission,
			})
		: null;
	let opened: Awaited<ReturnType<typeof openKernelRuntimeTurn>>;
	let indexBumped = conversation !== null;
	try {
		try {
			opened = await openKernelRuntimeTurn(context.db, {
				run,
				events: [received, started],
				conversation,
				submission,
			});
		} catch (error) {
			// The index is a rebuildable read model and its write-through has
			// always been fail-soft; a batch is atomic, so a failed one wrote
			// nothing and the ingress rows land again without the bump, which then
			// takes the write-through below (fail-soft there too).
			if (!conversation || error instanceof KernelRuntimeEventConflictError)
				throw error;
			console.warn(
				"[kernelRuntime] turn-start batch failed with the conversation-index bump; retrying without it",
				{ exception: safeExceptionTopology(error) },
			);
			indexBumped = false;
			opened = await openKernelRuntimeTurn(context.db, {
				run,
				events: [received, started],
				conversation: null,
				submission,
			});
		}
	} catch (error) {
		if (error instanceof KernelRuntimeEventConflictError)
			throw createError(
				ErrorCodes.CONFLICT,
				"Kernel runtime event conflicts with immutable causal identity",
			);
		throw error;
	}
	const [receivedPersisted, startedPersisted] = opened.events;
	if (!receivedPersisted || !startedPersisted)
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"kernel turn start batch returned fewer events than it wrote",
		);
	const askedChat = runAskedChat(input.run.metadata);
	// A first delivery bumped the index inside the batch. A replay that still
	// inserted (a legacy partial write) takes the write-through instead.
	// The index write-through(s) and a separate submission admit touch
	// different rows, so they go out together.
	const [receivedEvent, startedEvent] = await Promise.all([
		indexBumped
			? Promise.resolve({
					event: normalizeHomeEvent(receivedPersisted.row),
					inserted: receivedPersisted.inserted,
				})
			: finishPersistedKernelRuntimeEvent(context, receivedPersisted),
		finishPersistedKernelRuntimeEvent(context, startedPersisted),
		submission
			? undefined
			: admitKernelRunSubmission(context, input.run, input.submission),
		askedChat && receivedPersisted.inserted
			? showInAskedChat(context, receivedPersisted.row, askedChat)
			: undefined,
	]);
	return {
		receivedEvent: receivedEvent.event,
		startedEvent: startedEvent.event,
		inserted: receivedPersisted.inserted,
	};
}

/**
 * Orphan-sweep propagation: when `sweepOrphanRuns` seals a delegated CHILD run
 * as `run.failed` (runtime dropped, no terminal event), the parent Home run
 * and its delegation receipt otherwise keep saying "Running" forever — the
 * read-path reconcile only re-derives from child status when the row is read,
 * and a sealed child with no operator reading the thread never gets there.
 *
 * Resolves the Home run row by (org, delegated tedi, child run id) and, when
 * it is still non-terminal, drives it through the EXISTING failure path
 * ({@link recordHomeDelegationDispatchFailure}: run row → failed, `run.failed`
 * + `message.completed` events, delegation failure envelope). A row already
 * terminal, or no linked Home run, is a no-op. Fail-soft: returns whether a
 * propagation happened; never throws (the sweep records its own errors).
 */
export async function propagateSweptChildFailureToHomeRun(
	context: BaseContext,
	input: {
		organizationId: string;
		delegatedTediId: string;
		childRunId: string;
		/** Why the sweep sealed the child — surfaces in the failure envelope. */
		message: string;
		failedAt?: string;
	},
): Promise<boolean> {
	try {
		const row = await findKernelRuntimeRunByChild(context.db, {
			organizationId: input.organizationId,
			delegatedTediId: input.delegatedTediId,
			childRunId: input.childRunId,
		});
		if (!row) return false;
		if (
			row.status === "completed" ||
			row.status === "failed" ||
			row.status === "canceled"
		) {
			return false;
		}
		await recordHomeDelegationDispatchFailure(context, {
			childConversationId: optionalString(
				nonNullRecord(row.metadata)?.childConversationId,
			),
			childRunId: input.childRunId,
			conversationId: row.conversationId,
			delegatedTediId: input.delegatedTediId,
			error: input.message,
			existingMetadata: nonNullRecord(row.metadata),
			failedAt: input.failedAt,
			organizationId: input.organizationId,
			reason: "runtime_unavailable",
			runId: row.id,
		});
		return true;
	} catch (error) {
		console.warn("[kernelRuntime] swept-child failure propagation failed", {
			childRunId: input.childRunId,
			exception: safeExceptionTopology(error),
		});
		return false;
	}
}

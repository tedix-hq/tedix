import type {
	TediRunStatus,
	TediRuntimeEventKind,
} from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { TediRuntimeEventKindSchema } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import { type BaseContext } from "../../orpc";
import { stalledChildRunStatus } from "./child-run-stall";
import { disposeTerminalDirectDelegationWorkItem } from "./delegation-terminal";
import { recordDelegationWorkItemHeartbeat } from "./delegation-heartbeat";
import {
	DelegationWorkItemReadError,
	resolveDelegationWorkItemId,
} from "./delegation-work-item-link";
import { readOptionalHomePlanFromRun } from "./home-plan";
import {
	childRunStatusKey,
	errorMessage,
	isTerminalHomeRunStatus,
	nonNullRecord,
	shouldFailSoftHomeRunSetRead,
} from "./runtime-shared";
import { normalizeHomeRunRecord } from "./run-store-normalization";
import { reconcileHomePlanRunRowFromChildStatus } from "./run-store-plan";
import { kernelUnblockEnqueue } from "./run-store-unblock-enqueue";
import { asyncCompletionAssistantMessageId } from "./kernel-event-rows";
import { stopCanceledParentChildIfLive } from "./run-store-child-stop";
import { reconcileStaleDelegationDispatch } from "./run-store-stale-dispatch";
import {
	repairTerminalHomeRunCompletion,
	settleTerminalHomeRunSubmission,
} from "./run-store-terminal-repair";
import { recordHomeDelegationCompletionMessage } from "./run-store-completion";
import { recordHomeDelegationProgressMessage } from "./run-store-delegation-events";

export async function reconcileHomeRunRowsFromChildStatus(
	context: BaseContext,
	input: {
		childRunStatuses: Map<string, Record<string, unknown>>;
		unavailableChildRunKeys?: ReadonlySet<string>;
		rows: KernelRuntimeRun[];
		/** Only completion wakes may repair terminal history. */
		repairTerminal?: boolean;
		/** Collects children whose run ended while its Work Item was unreadable. */
		unreadWorkItemChildRunIds?: Set<string>;
	},
): Promise<KernelRuntimeRun[]> {
	return Promise.all(
		input.rows.map(async (row) => {
			const plan = readOptionalHomePlanFromRun(row);
			if (plan) {
				return reconcileHomePlanRunRowFromChildStatus(context, {
					childRunStatuses: input.childRunStatuses,
					plan,
					row,
				});
			}
			if (!row.delegatedTediId || !row.childRunId) return row;
			const childKey = childRunStatusKey(row.delegatedTediId, row.childRunId);
			const observedChildRunStatus = input.childRunStatuses.get(childKey);
			// A child past its delegation deadline that never settled has lost its
			// turn; settle it failed through the ordinary terminal path below.
			const stalled =
				observedChildRunStatus &&
				!isTerminalHomeRunStatus(row.status as TediRunStatus)
					? stalledChildRunStatus(row, observedChildRunStatus)
					: null;
			if (stalled) {
				console.warn("[kernelRuntime] delegated child stalled past deadline", {
					runId: row.id,
					childRunId: row.childRunId,
					childRunLatestEventAt: observedChildRunStatus?.childRunLatestEventAt,
				});
				input.childRunStatuses.set(childKey, stalled);
			}
			const terminalRow = isTerminalHomeRunStatus(row.status as TediRunStatus);
			const childRunStatus = terminalRow
				? undefined
				: (stalled ?? observedChildRunStatus);
			// Post-cancel child reconcile: a parent already `canceled` with a linked
			// child means the dispatch may have slipped through the cancel race —
			// stop the still-live child via the same mechanism cancelKernelRunCore
			// uses (marker-gated single shot; fail-soft; parent stays canceled).
			// Terminal parents are excluded from the batch child-status read, so
			// canceled rows always land in the `!childRunStatus` path below.
			const canceledStopRow =
				row.status === "canceled"
					? await stopCanceledParentChildIfLive(context, row)
					: null;
			if (canceledStopRow) row.metadata = canceledStopRow.metadata;
			// Refreshes consume persisted terminal evidence; repair belongs to completion.
			if (
				terminalRow &&
				(!input.repairTerminal ||
					nonNullRecord(row.metadata)?.delegationDisposedChildRunId ===
						row.childRunId)
			)
				return canceledStopRow ?? row;
			if (
				!isTerminalHomeRunStatus(row.status as TediRunStatus) &&
				input.unavailableChildRunKeys?.has(childKey)
			)
				return row;
			if (!childRunStatus) {
				// Home timeout is not a child terminal receipt or Attempt settlement.
				const failure = nonNullRecord(
					nonNullRecord(row.metadata)?.delegationFailure,
				);
				if (
					failure?.childStillRunning === true ||
					failure?.reason === "dispatch_failed"
				)
					return canceledStopRow ?? row;
				if (terminalRow) {
					await repairTerminalHomeRunCompletion(
						context,
						row,
						input.childRunStatuses,
						input.unreadWorkItemChildRunIds,
					);
					return canceledStopRow ?? row;
				}
				return reconcileStaleDelegationDispatch(context, row);
			}
			const run = normalizeHomeRunRecord(row, input.childRunStatuses);
			const latestEventKindParse =
				typeof run.metadata?.childRunLatestEventKind === "string"
					? TediRuntimeEventKindSchema.safeParse(
							run.metadata.childRunLatestEventKind,
						)
					: null;
			const latestEventKind: TediRuntimeEventKind | undefined =
				latestEventKindParse?.success === true
					? latestEventKindParse.data
					: undefined;
			const latestEventAt =
				typeof run.metadata?.childRunLatestEventAt === "string"
					? run.metadata.childRunLatestEventAt
					: null;
			const preview =
				typeof run.metadata?.childRunPreview === "string"
					? run.metadata.childRunPreview
					: null;
			const terminal = isTerminalHomeRunStatus(run.status);
			const nextMetadata = toJsonRecord({
				...nonNullRecord(row.metadata),
				...nonNullRecord(run.metadata),
				source: "kernelRuntime.reconcileChildStatus",
			});
			const nextProgressValue = run.progress?.current ?? null;
			const nextProgressLabel = run.progress?.label ?? null;
			const nextProgressDetail = run.progress?.detail ?? null;
			const nextCompletedAt = run.completedAt ?? null;
			const nextUpdatedAt = run.updatedAt ?? row.updatedAt ?? row.createdAt;
			// The execution reply remains readable while target acceptance is pending.
			const nextOutputMessageId =
				terminal && row.delegatedTediId && row.childRunId
					? asyncCompletionAssistantMessageId(row.id)
					: (row.outputMessageId ?? null);
			const nextRow = {
				...row,
				status: run.status,
				progressValue: nextProgressValue,
				progressLabel: nextProgressLabel,
				progressDetail: nextProgressDetail,
				latestEventKind: latestEventKind ?? null,
				latestEventAt,
				outputMessageId: nextOutputMessageId,
				preview,
				completedAt: nextCompletedAt,
				updatedAt: nextUpdatedAt,
				metadata: nextMetadata,
			};
			const unchanged =
				row.status === run.status &&
				(row.progressValue ?? null) === nextProgressValue &&
				(row.progressLabel ?? null) === nextProgressLabel &&
				(row.progressDetail ?? null) === nextProgressDetail &&
				(row.latestEventKind ?? null) === (latestEventKind ?? null) &&
				(row.latestEventAt ?? null) === latestEventAt &&
				(row.outputMessageId ?? null) === nextOutputMessageId &&
				(row.preview ?? null) === preview &&
				(row.completedAt ?? null) === nextCompletedAt &&
				(row.updatedAt ?? null) === nextUpdatedAt;
			if (unchanged) return row;
			try {
				const transitioned = await transitionKernelRuntimeRunStatus(
					context.db,
					{
						id: row.id,
						organizationId: row.organizationId,
						fromStatus: row.status,
						expectedUpdatedAt: row.updatedAt,
						patch: {
							status: run.status,
							progressValue: nextProgressValue,
							progressLabel: nextProgressLabel,
							progressDetail: nextProgressDetail,
							latestEventKind,
							latestEventAt,
							outputMessageId: nextOutputMessageId,
							preview,
							completedAt: nextCompletedAt,
							updatedAt: nextUpdatedAt,
							metadata: nextMetadata,
						},
					},
				);
				if (!transitioned) {
					return (
						(await getKernelRuntimeRun(context.db, {
							id: row.id,
							organizationId: row.organizationId,
						})) ?? row
					);
				}
				if (terminal) {
					try {
						// Persist the proof verdict before publishing the completion message.
						const disposition = await disposeTerminalDirectDelegationWorkItem(
							context,
							{
								createdAt: nextCompletedAt ?? nextUpdatedAt,
								metadata: nextMetadata,
								preview,
								row,
								run,
							},
							{ enqueue: kernelUnblockEnqueue(context) },
						);
						await recordHomeDelegationCompletionMessage(context, {
							createdAt: nextCompletedAt ?? nextUpdatedAt,
							disposition,
							latestEventAt,
							latestEventKind,
							preview,
							row,
							run,
						});
						// Settle after the reply: submission.settled closes open run
						// streams, and the reply is dated before it.
						await settleTerminalHomeRunSubmission(
							context,
							row,
							disposition?.handedToRunner ? "completed" : run.status,
						);
						const metadata = {
							...nextMetadata,
							delegationDisposedChildRunId: row.childRunId,
							...(disposition?.handedToRunner ? { handedToRunner: true } : {}),
						};
						const stamped = await transitionKernelRuntimeRunStatus(context.db, {
							organizationId: row.organizationId,
							id: row.id,
							fromStatus: run.status,
							expectedUpdatedAt: nextUpdatedAt,
							patch: { metadata },
						});
						if (stamped) nextRow.metadata = metadata;
					} catch (error) {
						if (error instanceof DelegationWorkItemReadError)
							input.unreadWorkItemChildRunIds?.add(row.childRunId);
						console.warn("[kernelRuntime] terminal completion failed", {
							error: errorMessage(error),
							runId: row.id,
						});
					}
				} else {
					// Surface INTERMEDIATE child progress live: a non-terminal child
					// advance (queued→running→streaming, fresh preview/delta) emits a
					// work-card progress event so the parent card updates during
					// delegation, not only on the queued→completed jump. Idempotent per
					// child latestEventAt — repeated reconcile polls over the same child
					// event collapse to one event id.
					await recordHomeDelegationProgressMessage(context, {
						createdAt: nextUpdatedAt,
						latestEventAt,
						latestEventKind,
						preview,
						row,
						run,
					});
					// Step 3 — heartbeat: mirror INTERMEDIATE liveness onto the Work Item.
					// The writer buckets pulses per minute and never copies raw previews;
					// exact tool/delta events remain in the child trace.
					// A failed lookup only skips this pulse.
					const heartbeatWorkItemId = await resolveDelegationWorkItemId(
						context,
						row,
					).catch((error: unknown) => {
						console.warn("[kernelRuntime] heartbeat Work Item lookup failed", {
							runId: row.id,
							childRunId: row.childRunId,
							error: errorMessage(error),
						});
						return null;
					});
					if (heartbeatWorkItemId) {
						await recordDelegationWorkItemHeartbeat(context, {
							childRunId: row.childRunId,
							createdAt: nextUpdatedAt,
							delegatedTediId: row.delegatedTediId,
							latestEventAt,
							latestEventKind: latestEventKind ?? null,
							organizationId: row.organizationId,
							progress: run.progress
								? {
										current: run.progress.current,
										label: run.progress.label,
									}
								: null,
							workItemId: heartbeatWorkItemId,
						});
					}
				}
				return nextRow;
			} catch (error) {
				if (shouldFailSoftHomeRunSetRead(error)) {
					console.warn("[kernelRuntime] run-set reconciliation failed", {
						runId: row.id,
						childRunId: row.childRunId,
						error: errorMessage(error),
					});
					return row;
				}
				throw error;
			}
		}),
	);
}

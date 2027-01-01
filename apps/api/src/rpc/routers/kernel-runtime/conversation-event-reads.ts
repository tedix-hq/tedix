import { findAskedConversation } from "../../../services/asked-chat";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { ownKeyFallbackFromEvents } from "../kernel/child-run-assistant-result";
import type { OwnKeyFallback } from "@tedix/api-contract/schemas/model-fallback";
import { AUTHZ } from "../../orpc-authorization";
import { excludeWithdrawnSteering } from "../kernel/steering-history";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import { type KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import {
	nonNullRecord,
	resolveOrganizationId,
	shouldFailSoftKernelRuntimeRead,
} from "../kernel/runtime-shared";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import {
	type KernelConversationRow,
	getKernelConversation,
} from "@tedix/db/queries/kernel-conversations/reads";
import { authed } from "./procedures";
import { normalizeHomeMessage } from "./policy-normalization";
import { isHomeMessageEvent } from "./kernel-conversation-filters";
import { readKernelRunRecordsForConversation } from "./kernel-conversation-index";
import { readChildRunStatuses } from "./home-plan-relations";
import {
	RUN_EVENT_STREAM_PAGE,
	longPollDelayMs,
	buildSelectedRunEventStreamPage,
	kernelStreamRow,
} from "./run-event-stream";
import {
	collapseHomeDelegationNarration,
	readHomeNarrationClass,
} from "../kernel/home-narration";
import { stripDelegationOutcome } from "../kernel/delegation-outcome";
import { plainDelegationFailureContent } from "../kernel/run-store-content";
import { optionalString } from "@tedix/worker-kit/text";

/**
 * A `conversation.updated` payload's permanent-delete marker — the same shape
 * the index write-through reads (top level or nested under
 * `conversation`).
 */
function conversationEventHasDeletedMarker(payload: unknown): boolean {
	const record = nonNullRecord(payload);
	return (
		optionalString(nonNullRecord(record?.conversation)?.deletedAt) !==
			undefined || optionalString(record?.deletedAt) !== undefined
	);
}

/**
 * The conversation-scoped durable stream: every kernel event that carries no
 * run id, in the same offset/receipt envelope as `readRunEvents`. The
 * `conversation.updated` family (rename, pin, archive/restore, auto-title)
 * lives here; without this lane those events were unreachable by any stream
 * consumer and mounted surfaces depended on the list poll.
 *
 * Deletion is the one event the ledger can no longer carry: `deleteConversation`
 * purges the conversation's event rows, so the terminal frame is derived from
 * the content-free `kernel_conversations` tombstone with a deterministic id —
 * resumable, dedupe-safe, and exactly the `conversation.updated` marker the
 * projection records for a soft delete.
 */
export const readConversationEventsRoute = authed.readConversationEvents
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		const authorizedConversation = await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "read",
		});
		const waitMs = Math.min(Math.max(input.waitMs ?? 0, 0), 30_000);
		const pageLimit = Math.min(
			Math.max(input.limit ?? RUN_EVENT_STREAM_PAGE, 1),
			RUN_EVENT_STREAM_PAGE,
		);
		const deadline = Date.now() + waitMs;
		let polls = 0;
		const start = input.offset ?? 0;
		// Access is fixed for this request, whose wait is capped at 30 seconds.
		while (true) {
			let conversation: KernelConversationRow | undefined;
			let rows: KernelRuntimeEvent[];
			try {
				[conversation, rows] = await Promise.all([
					polls === 0 && context.authType === "user"
						? authorizedConversation
						: getKernelConversation(context.db, {
								organizationId,
								conversationId,
							}),
					listKernelRuntimeEvents(context.db, {
						organizationId,
						conversationId,
						runIdNull: true,
						order: "asc",
						limit: pageLimit,
						offset: start,
					}),
				]);
			} catch (error) {
				if (shouldFailSoftKernelRuntimeRead(error)) {
					console.warn("[kernelRuntime] conversation events read failed", {
						organizationId,
						conversationId,
						exception: safeExceptionTopology(error),
					});
					return {
						events: [],
						stream: {
							streamId: `home:conversation:${conversationId}`,
							offset: start,
							nextOffset: start,
							closed: false,
						},
					};
				}
				throw error;
			}
			const page = buildSelectedRunEventStreamPage(
				rows.map(kernelStreamRow),
				[],
				{ runId: conversationId, start },
			);
			page.stream.streamId = `home:conversation:${conversationId}`;
			const deletedAt = conversation?.deletedAt ?? null;
			// The tombstone frame occupies the position after the last live row;
			// a full page means more live rows remain, so the marker waits for
			// the next (empty-tail) read.
			if (deletedAt !== null && rows.length < pageLimit) {
				page.stream.closed = true;
				const ledgerFrame = page.events.findLast(
					(event) =>
						event.kind === "conversation.updated" &&
						conversationEventHasDeletedMarker(event.payload),
				);
				if (ledgerFrame) {
					page.stream.terminalEventId = ledgerFrame.id;
				} else {
					const frame = {
						id: homeRuntimeEventId({
							organizationId,
							kind: "conversation.updated",
							conversationId,
							suffix: `deleted:${deletedAt}`,
						}),
						kind: "conversation.updated",
						conversationId,
						payload: {
							conversation: { deletedAt },
							deletedAt,
							source: "kernelRuntime.deleteConversation",
						},
						createdAt: deletedAt,
					};
					page.events.push(frame);
					page.stream.nextOffset = start + page.events.length;
					page.stream.terminalEventId = frame.id;
				}
			}
			if (
				waitMs === 0 ||
				page.events.length > 0 ||
				page.stream.closed ||
				Date.now() >= deadline
			) {
				return page;
			}
			await new Promise((resolve) =>
				setTimeout(resolve, longPollDelayMs(polls++, deadline - Date.now())),
			);
		}
	});

function readMessageCursor(cursor: string | undefined) {
	if (cursor?.startsWith("[")) {
		try {
			const key: unknown = JSON.parse(cursor);
			if (
				Array.isArray(key) &&
				key.length === 2 &&
				typeof key[0] === "string" &&
				typeof key[1] === "string"
			) {
				return { createdBefore: key[0], createdBeforeId: key[1] };
			}
		} catch {
			// Keep the timestamp-only behavior for old cursors.
		}
	}
	return { createdBefore: cursor };
}

export const readMessagesRoute = authed.readMessages
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "read",
		});
		const limit = input.limit ?? 100;
		const rowReadLimit = limit * 3;
		let rows: KernelRuntimeEvent[];
		try {
			rows = await listKernelRuntimeEvents(context.db, {
				organizationId,
				conversationId,
				kinds: [
					"message.received",
					"message.completed",
					"run.completed",
					"step.retry",
				],
				...readMessageCursor(input.cursor),
				order: "desc",
				limit: rowReadLimit,
			});
		} catch (error) {
			if (shouldFailSoftKernelRuntimeRead(error)) {
				console.warn("[kernelRuntime] message history read failed", {
					organizationId,
					conversationId,
					exception: safeExceptionTopology(error),
				});
				return {
					messages: [],
					nextCursor: null,
				};
			}
			throw error;
		}
		const scannedBoundary = rows.length === rowReadLimit ? rows.at(-1) : null;
		rows = await excludeWithdrawnSteering(
			context.db,
			organizationId,
			conversationId,
			rows,
		);
		const orderedRows = [...rows].reverse();
		const completedRuns = new Map<string, string>();
		/** Runs whose reply moved from the organization's own key to Tedix credits. */
		const movedRuns = new Map<string, OwnKeyFallback>();
		for (const row of orderedRows) {
			if (row.kind === "run.completed" && row.runId) {
				completedRuns.set(row.runId, row.createdAt);
			}
			const moved = row.runId ? ownKeyFallbackFromEvents([row]) : null;
			if (moved && row.runId) movedRuns.set(row.runId, moved);
		}
		// Run records FIRST: they carry the classified per-turn state, and
		// `readChildRunStatuses` needs them to skip live child reads for turns
		// whose parent run is already terminal (one turn, one status).
		const homeRunsById = await readKernelRunRecordsForConversation(context, {
			conversationId,
			organizationId,
			limit: rowReadLimit,
		});
		const childRunStatuses = await readChildRunStatuses(
			context,
			orderedRows,
			homeRunsById,
		);
		const messageRowsDesc = rows.filter(isHomeMessageEvent).slice(0, limit);
		const pageBoundary =
			messageRowsDesc.length === limit
				? messageRowsDesc.at(-1)
				: scannedBoundary;
		const messageRows = [...messageRowsDesc].reverse().sort((a, b) => {
			// Completion events now carry their actual append time so offset-stream
			// readers cannot miss a late insert. Preserve the transcript's invariant
			// independently: within one run, the accepted user turn always precedes
			// its assistant completion, regardless of storage/insertion timing.
			if (a.runId && a.runId === b.runId) {
				if (a.kind === "message.received" && b.kind === "message.completed") {
					return -1;
				}
				if (a.kind === "message.completed" && b.kind === "message.received") {
					return 1;
				}
			}
			return 0;
		});
		// One delegation = one row. Delegation lifecycle NARRATION (dispatch ack,
		// cancel marker, status-only terminal restatement) duplicates the
		// delegation receipt rendered from the very same row's metadata. The
		// ledger keeps every row verbatim; the rendered transcript drops the
		// duplicates and blanks the prose on the row that owns the receipt.
		const narration = collapseHomeDelegationNarration(messageRows);
		return {
			messages: messageRows.flatMap((row) => {
				const disposition = narration.get(row.id);
				if (disposition === "drop") return [];
				const normalized = normalizeHomeMessage(
					row,
					completedRuns,
					childRunStatuses,
					homeRunsById,
				);
				// A delegated reply carries its own run's move in its metadata.
				const ownKeyFallback =
					row.kind === "message.completed" && row.runId && !row.childRunId
						? movedRuns.get(row.runId)
						: undefined;
				const message = ownKeyFallback
					? {
							...normalized,
							metadata: { ...normalized.metadata, ownKeyFallback },
						}
					: normalized;
				if (disposition === "blank") {
					return [
						{
							...message,
							content: "",
							metadata: {
								...message.metadata,
								homeNarration: readHomeNarrationClass(row.payload),
							},
						},
					];
				}
				if (
					row.childRunId &&
					message.id === `${message.runId}:async-completion:assistant`
				) {
					return [
						{
							...message,
							content: plainDelegationFailureContent(
								stripDelegationOutcome(message.content),
							),
						},
					];
				}
				return [message];
			}),
			nextCursor: pageBoundary
				? JSON.stringify([pageBoundary.createdAt, pageBoundary.id])
				: null,
		};
	});

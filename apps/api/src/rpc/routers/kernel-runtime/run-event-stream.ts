import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import { HOME_RUN_EVENTS_PAGE_MAX } from "@tedix/api-contract/schemas/kernel-run-trace";
import type { KernelRuntimeEvent } from "@tedix/db/schema/cognitive-runtime";
import type { TediRuntimeEventRow } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import type { RuntimeStreamReadOutput } from "@tedix/api-contract/schemas/runtime-submissions";
import { readOptionalHomePlanFromRun } from "../kernel/home-plan";

export const RUN_EVENT_STREAM_PAGE = HOME_RUN_EVENTS_PAGE_MAX;

/**
 * Wait before the next re-read of a long-poll: 1 s, then 1.5 s, 2.25 s, and
 * at most 3 s. Each re-read checks access and reads the event page again;
 * at one per second a 30 s poll made ~45 D1 queries (21 Nov 2026), and many
 * open viewers together overloaded main D1.
 */
export function longPollDelayMs(polls: number, remainingMs: number) {
	return Math.max(0, Math.min(1000 * 1.5 ** polls, 3000, remainingMs));
}

export const TERMINAL_RUN_EVENT_KINDS = [
	"run.completed",
	"run.failed",
	"run.canceled",
	"submission.settled",
] as const;

export const TERMINAL_RUN_EVENT_KIND_SET = new Set<string>(
	TERMINAL_RUN_EVENT_KINDS,
);

export const RUN_EVENT_RECEIPT_KINDS = [
	...TERMINAL_RUN_EVENT_KINDS,
	"submission.admitted",
] as const;

export const RUN_EVENT_RECEIPT_ROWS = 32;

export type RunEventStreamRow = {
	id: string;
	kind: string;
	conversationId: string | null;
	runId: string | null;
	messageId: string | null;
	causeEventId?: string | null;
	toolCallId: string | null;
	approvalRequestId: string | null;
	artifactId: string | null;
	sequence: number | null;
	delta: string | null;
	payload: Record<string, unknown> | null;
	createdAt: string;
};

export function parseRunEventPayload(
	value: unknown,
): Record<string, JsonValue> | undefined {
	const parsed = JsonValueSchema.safeParse(value);
	if (
		!parsed.success ||
		parsed.data === null ||
		typeof parsed.data !== "object" ||
		Array.isArray(parsed.data)
	) {
		return undefined;
	}
	return parsed.data;
}

/**
 * Terminal values of `kernelRuntimeRuns.status` (`TEDI_RUN_STATUS_VALUES` in
 * `packages/db/src/schema/cognitive-runtime.ts`) — the row's own authoritative
 * lifecycle state, independent of any event written into its stream.
 */

export /**
 * Terminal values of `kernelRuntimeRuns.status` (`TEDI_RUN_STATUS_VALUES` in
 * `packages/db/src/schema/cognitive-runtime.ts`) — the row's own authoritative
 * lifecycle state, independent of any event written into its stream.
 */
const TERMINAL_KERNEL_RUN_ROW_STATUSES = new Set([
	"completed",
	"failed",
	"canceled",
]);

/**
 * Pure pagination + terminal-detection for a run's durable event stream.
 * `offset` is a run-local ordinal over the (createdAt, id)-ordered events;
 * callers resume by passing the previous `nextOffset`. `tail=N` returns the
 * latest N events. `closed`/`terminalEventId` are set once a terminal run or
 * submission event is present, and `submissionId` is lifted from a submission.*
 * event payload. Exported for unit tests.
 *
 * `rowStatus` (the parent Home run's OWN `kernelRuntimeRuns.status`, passed by
 * the caller only when reading that run's own stream — never a child's) is a
 * second, independent terminal signal that a `run.completed`/`failed`/`canceled`-
 * KIND event alone is NOT trustworthy without: delegation dispatch writes that
 * event kind at ACCEPT time (the child was successfully queued, not that it
 * finished — see the delegate-dispatch call sites in this file) while the row
 * itself stays `queued`/`running`, so a stream reader that only look at event
 * KIND sees `closed: true` for a run that is nowhere near done. When `rowStatus`
 * is supplied and disagrees with a run-kind terminal event, the run-kind signal
 * is ignored (event-KIND writes can be stale; the row is authoritative).
 * For a parent stream with a `submission.admitted` receipt, closure is deferred
 * until `submission.settled`: the run row can become terminal before delegation
 * outcome/audit finalization appends its final events. Child streams are never
 * gated by the parent's submission lifecycle.
 * Omitting `rowStatus` (existing callers, or the childRunId case where this
 * run's OWN row status says nothing about a DIFFERENT child run's completion)
 * preserves the original kind-only behavior exactly.
 */

/**
 * Pure pagination + terminal-detection for a run's durable event stream.
 * `offset` is a run-local ordinal over the (createdAt, id)-ordered events;
 * callers resume by passing the previous `nextOffset`. `tail=N` returns the
 * latest N events. `closed`/`terminalEventId` are set once a terminal run or
 * submission event is present, and `submissionId` is lifted from a submission.*
 * event payload. Exported for unit tests.
 *
 * `rowStatus` (the parent Home run's OWN `kernelRuntimeRuns.status`, passed by
 * the caller only when reading that run's own stream — never a child's) is a
 * second, independent terminal signal that a `run.completed`/`failed`/`canceled`-
 * KIND event alone is NOT trustworthy without: delegation dispatch writes that
 * event kind at ACCEPT time (the child was successfully queued, not that it
 * finished — see the delegate-dispatch call sites in this file) while the row
 * itself stays `queued`/`running`, so a stream reader that only look at event
 * KIND sees `closed: true` for a run that is nowhere near done. When `rowStatus`
 * is supplied and disagrees with a run-kind terminal event, the run-kind signal
 * is ignored (event-KIND writes can be stale; the row is authoritative).
 * For a parent stream with a `submission.admitted` receipt, closure is deferred
 * until `submission.settled`: the run row can become terminal before delegation
 * outcome/audit finalization appends its final events. Child streams are never
 * gated by the parent's submission lifecycle.
 * Omitting `rowStatus` (existing callers, or the childRunId case where this
 * run's OWN row status says nothing about a DIFFERENT child run's completion)
 * preserves the original kind-only behavior exactly.
 */
export function buildSelectedRunEventStreamPage(
	rows: RunEventStreamRow[],
	receiptRows: RunEventStreamRow[],
	opts: {
		runId: string;
		start: number;
		childRunId?: string;
		rowStatus?: string;
	},
): RuntimeStreamReadOutput {
	let runTerminalEventId: string | undefined;
	let submissionTerminalEventId: string | undefined;
	let latestTerminalEventId: string | undefined;
	let submissionId: string | undefined;
	// The bounded receipt query is DESC; restore chronological order so the
	// latest (createdAt,id) terminal wins exactly as it did in the full scan.
	const orderedReceiptRows = [...receiptRows].sort(
		(a, b) =>
			a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
	);
	for (const row of orderedReceiptRows) {
		if (TERMINAL_RUN_EVENT_KIND_SET.has(row.kind)) {
			latestTerminalEventId = row.id;
			if (row.kind === "submission.settled") {
				submissionTerminalEventId = row.id;
			} else {
				runTerminalEventId = row.id;
			}
		}
		if (
			row.kind === "submission.admitted" ||
			row.kind === "submission.settled"
		) {
			const sid = row.payload?.submissionId;
			if (typeof sid === "string") submissionId = sid;
		}
	}
	const rowConfirmsRunTerminal =
		opts.childRunId !== undefined ||
		opts.rowStatus === undefined ||
		TERMINAL_KERNEL_RUN_ROW_STATUSES.has(opts.rowStatus);
	// A Home turn with a durable submission is not fully settled when its run row
	// first becomes terminal. Delegation outcome/audit events are written during
	// finalization and `submission.settled` is the exactly-once fence that says
	// that phase committed. Closing on the earlier run.completed/run.failed receipt
	// made concurrent SSE consumers retire at different offsets (one live tab saw
	// 7 rows while another saw the later submission.settled row at offset 8).
	//
	// Once the settlement fence exists, report the latest terminal receipt already
	// visible in this bounded snapshot. Runs without a submission preserve the
	// row-gated run-terminal contract, and child streams remain kind-gated because
	// the parent submission does not own the child's event ledger.
	const submissionControlsClosure =
		opts.childRunId === undefined && submissionId !== undefined;
	const terminalEventId = submissionControlsClosure
		? submissionTerminalEventId
			? latestTerminalEventId
			: undefined
		: rowConfirmsRunTerminal
			? runTerminalEventId
			: undefined;
	return {
		events: rows.map((row) => ({
			id: row.id,
			kind: row.kind,
			conversationId: row.conversationId ?? undefined,
			runId: row.runId ?? undefined,
			messageId: row.messageId ?? undefined,
			causeEventId: row.causeEventId ?? undefined,
			toolCallId: row.toolCallId ?? undefined,
			approvalRequestId: row.approvalRequestId ?? undefined,
			artifactId: row.artifactId ?? undefined,
			sequence: row.sequence ?? undefined,
			delta: row.delta ?? undefined,
			payload: parseRunEventPayload(row.payload),
			createdAt: row.createdAt,
		})),
		stream: {
			streamId: opts.childRunId
				? `home:${opts.runId}:child:${opts.childRunId}`
				: `home:${opts.runId}`,
			offset: opts.start,
			nextOffset: opts.start + rows.length,
			closed: terminalEventId !== undefined,
			terminalEventId,
			submissionId,
		},
	};
}

export type DelegatedChildRunRef = {
	childRunId: string;
	delegatedTediId: string;
};

/**
 * Resolve a child selector from the already-authorized parent Home run. A raw
 * childRunId is never sufficient authorization: it must be one of the direct
 * delegation or Home-plan assignment references persisted on that parent.
 */

/**
 * Resolve a child selector from the already-authorized parent Home run. A raw
 * childRunId is never sufficient authorization: it must be one of the direct
 * delegation or Home-plan assignment references persisted on that parent.
 */
export function resolveDelegatedChildRunRef(
	runRow: KernelRuntimeRun,
	input: {
		childRunId: string;
		delegatedTediId?: string;
	},
): DelegatedChildRunRef | null {
	const direct =
		runRow.childRunId === input.childRunId && runRow.delegatedTediId
			? {
					childRunId: runRow.childRunId,
					delegatedTediId: runRow.delegatedTediId,
				}
			: null;
	const assignment = readOptionalHomePlanFromRun(runRow)?.assignments.find(
		(candidate) => candidate.childRunId === input.childRunId,
	);
	const resolved =
		direct ??
		(assignment?.childRunId
			? {
					childRunId: assignment.childRunId,
					delegatedTediId: assignment.ownerTediId,
				}
			: null);
	if (!resolved) return null;
	if (
		input.delegatedTediId &&
		input.delegatedTediId !== resolved.delegatedTediId
	) {
		return null;
	}
	return resolved;
}

export function kernelStreamRow(row: KernelRuntimeEvent): RunEventStreamRow {
	return {
		id: row.id,
		kind: row.kind,
		conversationId: row.conversationId,
		runId: row.runId,
		messageId: row.messageId,
		causeEventId: row.causeEventId,
		toolCallId: null,
		approvalRequestId: null,
		artifactId: null,
		sequence: row.sequence,
		delta: row.delta,
		payload: row.payload,
		createdAt: row.createdAt,
	};
}

export function childStreamRow(row: TediRuntimeEventRow): RunEventStreamRow {
	return {
		id: row.id,
		kind: row.kind,
		conversationId: row.conversationId,
		runId: row.runId,
		messageId: row.messageId,
		causeEventId: null,
		toolCallId: row.toolCallId,
		approvalRequestId: row.approvalRequestId,
		artifactId: row.artifactId,
		sequence: row.sequence,
		delta: row.delta,
		payload: row.payload,
		createdAt: row.createdAt,
	};
}

export function buildRunEventStreamPage(
	rows: RunEventStreamRow[],
	opts: {
		runId: string;
		offset?: number;
		tail?: number;
		childRunId?: string;
		rowStatus?: string;
	},
): RuntimeStreamReadOutput {
	const total = rows.length;
	const start =
		opts.tail && opts.tail > 0
			? Math.max(0, total - opts.tail)
			: Math.min(Math.max(0, opts.offset ?? 0), total);
	return buildSelectedRunEventStreamPage(
		rows.slice(start, start + RUN_EVENT_STREAM_PAGE),
		rows,
		{
			runId: opts.runId,
			start,
			childRunId: opts.childRunId,
			rowStatus: opts.rowStatus,
		},
	);
}

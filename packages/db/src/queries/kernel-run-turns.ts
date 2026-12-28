import { announceRunChange } from "../core-store/work-change";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbClient } from "../client";
import {
	buildRecordKernelConversationMessageStatement,
	type RecordKernelConversationMessageParams,
} from "./kernel-conversations/writes";
import {
	buildInsertApprovalExecutionReceiptStatement,
	type RecordApprovalExecutionReceiptParams,
} from "./approval-simulations";
import {
	type BuildStartFirstAttemptParams,
	buildStartFirstAttemptStatements,
} from "./runtime-submissions/attempts";
import {
	buildInsertKernelRuntimeEventIfAbsentStatement,
	buildInsertKernelRuntimeEventStatement,
	insertKernelRuntimeEventIfAbsent,
	resolveReplayedKernelRuntimeEvent,
} from "./kernel-runtime-events/writes";
import {
	type KernelRuntimeEvent,
	type NewKernelRuntimeEvent,
} from "../schema/runtime-event-ledgers";
import { type NewKernelRuntimeRun } from "./kernel-runtime-runs";
import {
	type TransitionKernelRuntimeRunStatusParams,
	buildTransitionKernelRuntimeRunStatusStatement,
} from "./kernel-run-updates";
import { kernelRuntimeRuns } from "../schema-pg/tables/kernel";

export interface SettleKernelRuntimeTurnParams {
	approvalReceipt?: RecordApprovalExecutionReceiptParams;
	run: TransitionKernelRuntimeRunStatusParams;
	/** Terminal transcript events in stream order, each without a `causeEventId`. */
	events: readonly NewKernelRuntimeEvent[];
}

export interface SettleKernelRuntimeTurnResult {
	/** False when the run had already left `fromStatus` (an operator cancel won). */
	runTransitioned: boolean;
	/** One entry per input event, in order; `inserted: false` is an idempotent replay. */
	events: Array<{ row: KernelRuntimeEvent; inserted: boolean }>;
}

/**
 * Land a turn's terminal run patch and its transcript events in one D1 batch
 * instead of one round trip per row. The patch is conditional and the inserts
 * are idempotent, so the statements are independent: a lost status CAS still
 * records the transcript, exactly as the sequential writes did. A replayed
 * event (empty `returning()`) is resolved to its existing row afterwards.
 */
export async function settleKernelRuntimeTurn(
	db: DbClient,
	params: SettleKernelRuntimeTurnParams,
): Promise<SettleKernelRuntimeTurnResult> {
	const runStatement = buildTransitionKernelRuntimeRunStatusStatement(
		db,
		params.run,
	);
	const eventStatements = params.events.map((event) =>
		buildInsertKernelRuntimeEventIfAbsentStatement(db, event),
	);
	const [runRows, ...eventRows] = params.approvalReceipt
		? await db
				.batch([
					runStatement,
					buildInsertApprovalExecutionReceiptStatement(
						db,
						params.approvalReceipt,
					),
					...eventStatements,
				])
				.then(([runs, _receipt, ...events]) => [runs, ...events] as const)
		: await db.batch([runStatement, ...eventStatements]);

	const events: SettleKernelRuntimeTurnResult["events"] = [];
	for (const [index, value] of params.events.entries()) {
		const inserted = eventRows[index]?.[0];
		if (inserted) {
			events.push({ row: inserted, inserted: true });
			continue;
		}
		const replay = await insertKernelRuntimeEventIfAbsent(db, value);
		if (!replay.row)
			throw new Error(
				`settleKernelRuntimeTurn: event ${value.id} was neither inserted nor found`,
			);
		events.push({ row: replay.row, inserted: replay.inserted });
	}
	announceRunChange(params.run.organizationId);
	return { runTransitioned: runRows.length > 0, events };
}

export interface OpenKernelRuntimeTurnParams {
	/** The persist-first run row (`onConflictDoNothing` on its id). */
	run: NewKernelRuntimeRun;
	/**
	 * `message.received` first, `run.started` second. The second may bind its
	 * `causeEventId` to the first: the batch inserts them in order inside one
	 * transaction, so the cause row exists by the time the INSERT…SELECT runs.
	 */
	events: readonly [
		received: NewKernelRuntimeEvent,
		started: NewKernelRuntimeEvent,
	];
	/**
	 * Conversation-index bump for the `message.received` row, composed only on
	 * a first delivery (the caller proves there is no prior `run.started` for
	 * this turn). `null` skips it — a replay must not double-count.
	 */
	conversation: RecordKernelConversationMessageParams | null;
	/**
	 * The run's first submission attempt and its `submission.admitted` receipt,
	 * composed only when the caller saw the submission freshly admitted. `null`
	 * leaves both to the caller.
	 */
	submission: {
		attempt: BuildStartFirstAttemptParams;
		admittedEvent: NewKernelRuntimeEvent;
	} | null;
}

export interface OpenKernelRuntimeTurnResult {
	/** One entry per input event, in order; `inserted: false` is an idempotent replay. */
	events: Array<{ row: KernelRuntimeEvent; inserted: boolean }>;
}

/**
 * Land a Home turn's ingress rows — the conversation-index bump, the
 * `message.received` and `run.started` events, the run row and its first
 * submission attempt — in one D1 batch instead of one round trip per row.
 * Every statement is idempotent or caller-gated, so the batch is equivalent
 * to the former sequential writes; a replayed event (empty `returning()`) is
 * resolved to its existing row afterwards, and a `run.started` whose cause is
 * missing raises `KernelRuntimeEventConflictError` exactly as the single
 * insert did.
 */
export async function openKernelRuntimeTurn(
	db: DbClient,
	params: OpenKernelRuntimeTurnParams,
): Promise<OpenKernelRuntimeTurnResult> {
	const [received, started] = params.events;
	const eventStatements = [
		buildInsertKernelRuntimeEventStatement(db, received),
		buildInsertKernelRuntimeEventStatement(db, started),
	] as const;
	const runStatement = db
		.insert(kernelRuntimeRuns)
		.values(params.run)
		.onConflictDoNothing({ target: kernelRuntimeRuns.id })
		.returning({ id: kernelRuntimeRuns.id });
	const conversationStatements = params.conversation
		? [buildRecordKernelConversationMessageStatement(db, params.conversation)]
		: [];
	const submissionStatements = params.submission
		? [
				...buildStartFirstAttemptStatements(db, params.submission.attempt),
				buildInsertKernelRuntimeEventIfAbsentStatement(
					db,
					params.submission.admittedEvent,
				),
			]
		: [];
	const statements: BatchItem<"sqlite">[] = [
		...conversationStatements,
		...eventStatements,
		runStatement,
		...submissionStatements,
	];
	const results = (
		await db.batch(
			statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
		)
	).slice(conversationStatements.length, conversationStatements.length + 2);
	const events: OpenKernelRuntimeTurnResult["events"] = [];
	for (const [index, value] of params.events.entries()) {
		const inserted = (results[index] as KernelRuntimeEvent[] | undefined)?.[0];
		if (inserted) {
			events.push({ row: inserted, inserted: true });
			continue;
		}
		const replay = await resolveReplayedKernelRuntimeEvent(db, value);
		if (!replay.row)
			throw new Error(
				`openKernelRuntimeTurn: event ${value.id} was neither inserted nor found`,
			);
		events.push({ row: replay.row, inserted: false });
	}
	announceRunChange(params.run.organizationId);
	return { events };
}

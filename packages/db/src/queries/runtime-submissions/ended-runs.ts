/**
 * Closing run records whose run has ended, across every organization.
 *
 * A record is closed only on stored proof of the end: a terminal run event, a
 * finished run record, or the outcome already reserved on the record. Anything
 * else stays open and is named with the reason. Closing writes the submission
 * ledger only; it never starts or re-drives a run and touches no charge.
 */

import { and, asc, eq, gt, gte, inArray, lt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { organizations, runtimeSubmissions } from "../../schema-pg/core";
import { getKernelRunForRecovery } from "../kernel-do-storage";
import { listKernelRuntimeEvents } from "../kernel-runtime-events/reads";
import { listTediRuntimeEvents } from "../kernel-runtime-events/tedi-reads";
import { getSkillRun } from "../skill-runs/reports";
import type { SkillRunRuntimeEnvironment } from "../skill-runs/shared";
import type { RuntimeSubmission } from "./read-models";
import { settleSubmission, type SubmissionSettleOutcome } from "./settlement";

const OPEN_STATUSES = ["admitted", "running", "reserved"] as const;
const RUN_KINDS = [
	"run.started",
	"run.completed",
	"run.failed",
	"run.canceled",
] as const;
export type RunEnd =
	| { outcome: SubmissionSettleOutcome; evidence: string; epoch?: number }
	| { outcome: null; evidence: string };

const open = (evidence: string): RunEnd => ({ outcome: null, evidence });

/** Stored times are ISO or `YYYY-MM-DD HH:MM:SS` (UTC). */
const millis = (value: string) =>
	Date.parse(
		value.includes("T") ? value : `${value.replace(" ", "T")}Z`,
	) as number;

function terminalOutcome(status: unknown): SubmissionSettleOutcome | null {
	if (status === "completed") return "settled";
	if (status === "failed") return "failed";
	if (status === "canceled") return "canceled";
	return null;
}

function endFromEvents(
	events: ReadonlyArray<{
		kind: string;
		createdAt: string;
		payload?: unknown;
	}>,
	quietBeforeMs: number,
): RunEnd {
	const sorted = [...events].sort(
		(a, b) => millis(a.createdAt) - millis(b.createdAt),
	);
	const last = sorted.filter((event) => event.kind !== "run.started").at(-1);
	if (!last) return open("no_end_event");
	const at = millis(last.createdAt);
	if (
		sorted.some(
			(event) => event.kind === "run.started" && millis(event.createdAt) > at,
		)
	)
		return open("started_again");
	const status = (last.payload as { status?: unknown } | null)?.status;
	let outcome: SubmissionSettleOutcome =
		last.kind === "run.failed" ? "failed" : "canceled";
	if (last.kind === "run.completed") {
		// A status such as `requires_approval` pauses the run; only a finished
		// one, or none, ends it.
		const finished =
			typeof status === "string" ? terminalOutcome(status) : "settled";
		if (!finished) return open(`run_completed_${status}`);
		outcome = finished;
	}
	if (!(at < quietBeforeMs)) return open("ended_recently");
	return { outcome, evidence: `${last.kind} event` };
}

/** What the stored records prove about one open run. */
export async function readRunEnd(
	db: DbClient,
	submission: RuntimeSubmission,
	options: { quietBefore: string; environment: SkillRunRuntimeEnvironment },
): Promise<RunEnd> {
	const { organizationId, runId } = submission;
	const quietBeforeMs = millis(options.quietBefore);
	if (submission.status === "reserved") {
		const reserved = submission.metadata?.reservedOutcome;
		return reserved === "settled" ||
			reserved === "failed" ||
			reserved === "canceled"
			? { outcome: reserved, evidence: "reserved outcome" }
			: open("reserved_without_outcome");
	}
	if (!runId) return open("no_run_id");

	if (submission.subjectKind === "kernel") {
		const run = await getKernelRunForRecovery(db, {
			id: runId,
			organizationId,
		});
		if (run?.status === "requires_approval")
			return open("waiting_for_approval");
		if (
			run &&
			!terminalOutcome(run.status) &&
			!(millis(run.updatedAt) < quietBeforeMs)
		)
			return open("run_record_changed_recently");
		const end = endFromEvents(
			await listKernelRuntimeEvents(db, {
				organizationId,
				runId,
				kinds: RUN_KINDS,
				order: "asc",
			}),
			quietBeforeMs,
		);
		if (end.outcome || end.evidence !== "no_end_event") return end;
		if (!run) return open("no_run_record_or_end_event");
		const outcome = terminalOutcome(run.status);
		return outcome
			? { outcome, evidence: "run record" }
			: open(`run_record_${run.status}`);
	}

	if (submission.sourceKind === "skill_workflow") {
		const run = await getSkillRun(
			db,
			runId,
			organizationId,
			options.environment,
		);
		if (run) {
			// A requested restart, or a start the engine has not accepted yet, can
			// still run.
			if (
				run.restartRequestedAt ||
				run.error?.startsWith("WORKFLOW_ADMISSION_")
			)
				return open("restart_or_start_pending");
			const outcome = terminalOutcome(run.status);
			return outcome
				? {
						outcome,
						evidence: "skill run record",
						epoch: run.executionEpoch ?? 0,
					}
				: open(`skill_run_${run.status}`);
		}
	}

	return endFromEvents(
		await listTediRuntimeEvents(db, {
			organizationId,
			tediId: submission.tediId ?? submission.subjectId,
			runId,
			kinds: RUN_KINDS,
			order: "asc",
		}),
		quietBeforeMs,
	);
}

export interface EndedRunResult {
	submission: RuntimeSubmission;
	end: RunEnd;
	closed: boolean;
}

/**
 * Read open records in id order and, unless `dryRun`, close those proven ended.
 * Stops at `limit` or `deadline`; `nextCursor` resumes after the last one read.
 */
export async function closeEndedRuns(
	db: DbClient,
	options: {
		/** Only records admitted at or after this ISO time. */
		createdFrom?: string;
		/** A run that ended, or a record that changed, after this is left alone. */
		quietBefore: string;
		environment: SkillRunRuntimeEnvironment;
		cursor?: string;
		limit: number;
		deadline?: number;
		dryRun?: boolean;
	},
): Promise<{ results: EndedRunResult[]; nextCursor: string | null }> {
	const text = (iso: string) => iso.slice(0, 19).replace("T", " ");
	const stored = (column: typeof runtimeSubmissions.createdAt) =>
		sql<string>`replace(${column}, 'T', ' ')`;
	const rows = await db
		.select()
		.from(runtimeSubmissions)
		.where(
			and(
				inArray(runtimeSubmissions.status, [...OPEN_STATUSES]),
				options.cursor ? gt(runtimeSubmissions.id, options.cursor) : undefined,
				options.createdFrom
					? gte(stored(runtimeSubmissions.createdAt), text(options.createdFrom))
					: undefined,
				lt(stored(runtimeSubmissions.updatedAt), text(options.quietBefore)),
			),
		)
		.orderBy(asc(runtimeSubmissions.id))
		.limit(options.limit + 1);
	const results: EndedRunResult[] = [];
	for (const submission of rows.slice(0, options.limit)) {
		if (
			options.deadline !== undefined &&
			results.length > 0 &&
			Date.now() >= options.deadline
		)
			break;
		const end = await readRunEnd(db, submission, options);
		let closed = false;
		if (end.outcome && !options.dryRun) {
			closed = (
				await settleSubmission(db, {
					submissionId: submission.id,
					organizationId: submission.organizationId,
					outcome: end.outcome,
					error:
						end.outcome === "failed"
							? `closed after the run ended (${end.evidence})`
							: null,
					...(end.epoch !== undefined
						? { expectedWorkflowExecutionEpoch: end.epoch }
						: {}),
				})
			).settled;
		}
		results.push({ submission, end, closed });
	}
	return {
		results,
		nextCursor:
			results.length < rows.length
				? (results.at(-1)?.submission.id ?? null)
				: null,
	};
}

/** Open records per organization and status, for counts before and after. */
export async function countOpenRuns(db: DbClient) {
	return db
		.select({
			organizationId: sql<string>`${runtimeSubmissions.organizationId}`.as(
				"organizationId",
			),
			organization: sql<string | null>`${organizations.slug}`.as(
				"organization",
			),
			status: sql<string>`${runtimeSubmissions.status}`.as("status"),
			open: sql<number>`count(*)`.mapWith(Number).as("open"),
		})
		.from(runtimeSubmissions)
		.leftJoin(
			organizations,
			eq(organizations.id, runtimeSubmissions.organizationId),
		)
		.where(inArray(runtimeSubmissions.status, [...OPEN_STATUSES]))
		.groupBy(
			runtimeSubmissions.organizationId,
			organizations.slug,
			runtimeSubmissions.status,
		)
		.orderBy(
			asc(runtimeSubmissions.organizationId),
			asc(runtimeSubmissions.status),
		);
}

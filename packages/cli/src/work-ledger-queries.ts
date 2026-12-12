import { GetAgentScorecardResultSchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stripControlChars } from "./terminal";
import type { WorkContext } from "./work";
import type { BoardResult } from "./work-identity";
import { resolveWorkItemId } from "./work-list-queries";
import { boardCall } from "./work-native";
import {
	fail,
	filterEvidenceRows,
	itemsFromList,
	ok,
	renderWorkAttemptsTable,
	renderWorkEventsTable,
	renderWorkEvidenceTable,
} from "./work-render";

/** Bounded cursor ledgers use the exact native CLI projections. */
const LEDGER_DEFAULT_LIMIT = 25;
const LEDGER_MAX_LIMIT = 100;

function ledgerLimit(requested: number | undefined): number {
	if (typeof requested !== "number" || !Number.isFinite(requested)) {
		return LEDGER_DEFAULT_LIMIT;
	}
	return Math.min(LEDGER_MAX_LIMIT, Math.max(1, Math.trunc(requested)));
}

/** Read one compact native ledger and preserve its canonical continuation. */
export async function listLedgerPage(
	ctx: WorkContext,
	callable: string,
	args: Record<string, unknown>,
	rowsKey: string,
	nextKey: string,
): Promise<BoardResult> {
	const tools: Record<string, string> = {
		"work.list_work_item_attempts": "work.list_work_attempt_cli_rows",
		"work.list_work_evidence": "work.list_work_evidence_cli_rows",
		"work.list_work_item_events": "work.list_work_event_cli_rows",
	};
	const call = await boardCall(ctx, tools[callable]!, args);
	if (call.error) return call;
	if (!isRecord(call.value) || !Array.isArray(call.value[rowsKey]))
		return {
			value: undefined,
			error: { message: "Malformed native Work ledger projection" },
		};
	return {
		value: { data: call.value[rowsKey], next: call.value[nextKey] ?? null },
	};
}

const EVIDENCE_DISPOSITIONS = [
	"pending",
	"accepted",
	"rejected",
	"superseded",
] as const;

/**
 * `evidence` — read a Work Item's evidence ledger.
 *
 * Kept after the review plane was retired: the ~22 in-flight items accepted
 * under the old contracts carry historical `work_evidence` rows, and those
 * rows must stay readable. Nothing decides them any more — there is no
 * `review-evidence` verb — so this is a ledger view, not half a review loop.
 */
export async function workEvidence(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work evidence requires a work item id");
	const disposition = ctx.work.disposition?.trim();
	if (disposition && !EVIDENCE_DISPOSITIONS.includes(disposition as never)) {
		throw new Error(
			`work evidence --disposition must be one of ${EVIDENCE_DISPOSITIONS.join("|")}`,
		);
	}
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await listLedgerPage(
		ctx,
		"work.list_work_evidence",
		{ id: resolvedId, limit: ledgerLimit(ctx.work.limit) },
		"data",
		"nextCursor",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list evidence for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = filterEvidenceRows(itemsFromList(call.value), {
		...(ctx.work.claimKey ? { claimKey: ctx.work.claimKey } : {}),
		...(disposition ? { disposition } : {}),
	});
	const nextCursor = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextCursor }, () =>
		console.log(renderWorkEvidenceTable(rows, ctx.color)),
	);
}

/** `attempts` — list a Work Item's attempt ledger (same ledger read path). */
export async function workAttempts(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work attempts requires a work item id");
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await listLedgerPage(
		ctx,
		"work.list_work_item_attempts",
		{ id: resolvedId, limit: ledgerLimit(ctx.work.limit) },
		"data",
		"nextCursor",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list attempts for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = itemsFromList(call.value);
	const nextCursor = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextCursor }, () =>
		console.log(renderWorkAttemptsTable(rows, ctx.color)),
	);
}

const workScorecardSchema = GetAgentScorecardResultSchema.pick({ daily: true });

export async function workScorecard(ctx: WorkContext): Promise<number> {
	const call = await boardCall(ctx, "work.get_agent_scorecard", {});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read agent scorecard: ${call.error.message}`,
		);

	const result = workScorecardSchema.safeParse(call.value);
	if (!result.success || !result.data.daily) {
		const message = "The server did not return a 24-hour agent scorecard.";
		return fail(ctx, { message }, message);
	}
	const rows = result.data.daily;
	return ok(ctx, rows, () => {
		if (rows.length === 0) {
			console.log("No agent activity in the last 24 hours.");
			return;
		}
		const printable = rows.map((row) => ({
			...row,
			agent: stripControlChars(row.agent),
			model: row.model === null ? "—" : stripControlChars(row.model),
		}));
		const width = printable.reduce(
			(max, row) => Math.max(max, row.agent.length),
			5,
		);
		console.log(
			`${"AGENT".padEnd(width)}  ${"RUNS".padStart(6)}  FINISHED  FAILED  MODEL`,
		);
		for (const row of printable) {
			console.log(
				`${row.agent.padEnd(width)}  ${String(row.runs).padStart(6)}  ${String(row.finished).padStart(8)}  ${String(row.failed).padStart(6)}  ${row.model}`,
			);
		}
	});
}

/** `events` — list a Work Item's immutable event ledger. */
export async function workEvents(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work events requires a work item id");
	const resolvedId = await resolveWorkItemId(ctx, id);
	const cursor = ctx.work.cursor?.trim();
	let afterSequence: number | undefined;
	if (cursor) {
		const parsed = Number(cursor);
		if (!Number.isSafeInteger(parsed) || parsed < 0)
			throw new Error(
				`work events --cursor requires a non-negative sequence number, got "${ctx.work.cursor}"`,
			);
		afterSequence = parsed;
	}
	const call = await listLedgerPage(
		ctx,
		"work.list_work_item_events",
		{
			id: resolvedId,
			limit: ledgerLimit(ctx.work.limit),
			...(afterSequence !== undefined ? { afterSequence } : {}),
		},
		"events",
		"nextSequence",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list events for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = itemsFromList(call.value);
	const nextSequence = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextSequence }, () =>
		console.log(renderWorkEventsTable(rows, ctx.color)),
	);
}

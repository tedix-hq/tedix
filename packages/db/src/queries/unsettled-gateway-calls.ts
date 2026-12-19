import { and, asc, desc, eq, gt, lte } from "drizzle-orm";
import type { DbClient } from "../client";
import { insertionSequence } from "../core-store/dialect";
import {
	billingSettlementCursors,
	billingUsageCharges,
	billingUsageQuarantines,
} from "../schema/billing-usage";
import { type TediCallCost, tediCallCosts } from "../schema/tedi-usage";
import { pendingGatewayCall } from "./pending-gateway-call";

/** Insertion order: D1 rowid, or the Postgres identity sequence. */
function callRowid(db: DbClient) {
	return insertionSequence(db, tediCallCosts).mapWith(Number);
}

export interface UnsettledGatewayCall {
	rowid: number;
	call: TediCallCost;
}

async function selectUnsettledBillableGatewayCalls(
	db: DbClient,
	limit: number,
	range: { afterRowid: number; throughRowid: number },
): Promise<UnsettledGatewayCall[]> {
	const rowid = callRowid(db);
	return db
		.select({ rowid: rowid.as("call_rowid"), call: tediCallCosts })
		.from(tediCallCosts)
		.leftJoin(
			billingUsageCharges,
			eq(billingUsageCharges.gatewayLogId, tediCallCosts.gatewayLogId),
		)
		.leftJoin(
			billingUsageQuarantines,
			eq(billingUsageQuarantines.gatewayLogId, tediCallCosts.gatewayLogId),
		)
		.where(
			and(
				gt(rowid, range.afterRowid),
				lte(rowid, range.throughRowid),
				pendingGatewayCall(),
			),
		)
		.orderBy(asc(rowid))
		.limit(limit);
}

const UNSETTLED_GATEWAY_CURSOR = "unsettled_gateway_calls";
/** Most rowids one incremental tick may walk past the watermark. */
const UNSETTLED_GATEWAY_SCAN_WINDOW = 20_000;
/** Time between completed historical recovery passes. */
const UNSETTLED_GATEWAY_FULL_SWEEP_MS = 24 * 60 * 60 * 1_000;

export interface UnsettledGatewayCallScan {
	/** `full` starts a paged backstop at rowid zero; `incremental` continues it. */
	mode: "full" | "incremental";
	/** Cursor observed before reading; the commit applies only on top of it. */
	expected: { afterRowid: number; fullSweepAt: string } | null;
	limit: number;
	/** Last rowid the read covered when it returned fewer than `limit` calls. */
	throughRowid: number;
	/** True when rows above `throughRowid` were not examined yet. */
	moreAbove: boolean;
	calls: UnsettledGatewayCall[];
	/** Independent historical recovery never holds new calls behind old pages. */
	backstop?: UnsettledGatewayCallScan;
	currentCalls?: UnsettledGatewayCall[];
	isBackstop?: true;
}

/**
 * Read the next settlement batch without scanning settled history.
 *
 * Reserved token rows are never updated after insert (only provider-unit
 * receipts are, and those carry a usage kind), so insertion order is a safe
 * watermark: a late Gateway row with an old `snapshot_at` still gets a rowid
 * above the cursor. One read covers at most `scanWindow` rowids. Once per
 * `fullSweepMs`, a separate backstop restarts at rowid zero. It uses the same
 * bounded pages without blocking the current queue behind historical rows.
 */
export async function scanUnsettledBillableGatewayCalls(
	db: DbClient,
	options: {
		limit: number;
		now: string;
		scanWindow?: number;
		fullSweepMs?: number;
	},
): Promise<UnsettledGatewayCallScan> {
	const scanWindow = options.scanWindow ?? UNSETTLED_GATEWAY_SCAN_WINDOW;
	const fullSweepMs = options.fullSweepMs ?? UNSETTLED_GATEWAY_FULL_SWEEP_MS;
	const [cursor] = await db
		.select({
			afterRowid: billingSettlementCursors.afterRowid,
			fullSweepAt: billingSettlementCursors.fullSweepAt,
		})
		.from(billingSettlementCursors)
		.where(eq(billingSettlementCursors.name, UNSETTLED_GATEWAY_CURSOR))
		.limit(1);
	// Read the head before the batch: a row inserted after this point gets a
	// higher rowid, so it is never behind the cursor this scan commits.
	// Newest row by index order, not max(): Postgres reads one entry of
	// idx_call_costs_sequence instead of aggregating the whole ledger.
	const [head] = await db
		.select({ rowid: callRowid(db).as("call_rowid") })
		.from(tediCallCosts)
		.orderBy(desc(callRowid(db)))
		.limit(1);
	const headRowid = head?.rowid ?? 0;
	const expected = cursor ?? null;
	const restart = !expected || expected.afterRowid > headRowid;
	const afterRowid = restart ? 0 : expected.afterRowid;
	const throughRowid = Math.min(headRowid, afterRowid + scanWindow);
	const calls = await selectUnsettledBillableGatewayCalls(db, options.limit, {
		afterRowid,
		throughRowid,
	});
	const scan: UnsettledGatewayCallScan = {
		mode: restart ? "full" : "incremental",
		expected,
		limit: options.limit,
		throughRowid,
		moreAbove: throughRowid < headRowid,
		calls,
	};
	// Bootstrap already visits history. Later backstops have their own cursor,
	// so a multi-tick recovery cannot delay newly inserted billable calls.
	if (restart) return scan;
	const [backstopCursor] = await db
		.select({
			afterRowid: billingSettlementCursors.afterRowid,
			fullSweepAt: billingSettlementCursors.fullSweepAt,
		})
		.from(billingSettlementCursors)
		.where(
			eq(billingSettlementCursors.name, `${UNSETTLED_GATEWAY_CURSOR}:backstop`),
		)
		.limit(1);
	const sweepAt = backstopCursor?.fullSweepAt ?? expected.fullSweepAt;
	if (sweepAt && Date.parse(options.now) - Date.parse(sweepAt) < fullSweepMs)
		return scan;
	const sweepAfter =
		sweepAt || (backstopCursor?.afterRowid ?? 0) > headRowid
			? 0
			: (backstopCursor?.afterRowid ?? 0);
	const sweepThrough = Math.min(headRowid, sweepAfter + scanWindow);
	const backstop: UnsettledGatewayCallScan = {
		isBackstop: true,
		mode: backstopCursor?.fullSweepAt === "" ? "incremental" : "full",
		expected: backstopCursor ?? null,
		limit: options.limit,
		throughRowid: sweepThrough,
		moreAbove: sweepThrough < headRowid,
		calls: await selectUnsettledBillableGatewayCalls(db, options.limit, {
			afterRowid: sweepAfter,
			throughRowid: sweepThrough,
		}),
	};
	return {
		...scan,
		currentCalls: calls,
		backstop,
		calls: [
			...new Map(
				[...calls, ...backstop.calls].map((call) => [call.rowid, call]),
			).values(),
		],
	};
}

/**
 * Move the watermark past what a scan examined. A transiently failed call holds
 * the watermark just below it for one more incremental attempt; a call that
 * fails again from the held position is left to the next full sweep, so one
 * poison row never stalls the queue. A full page advances only through its
 * last returned row; the next tick continues that bounded backstop.
 */
export async function commitUnsettledBillableGatewayScan(
	db: DbClient,
	scan: UnsettledGatewayCallScan,
	input: { failedRowids: number[]; now: string; scanWindow?: number },
): Promise<boolean> {
	if (scan.backstop) {
		const backstopCommitted = await commitUnsettledBillableGatewayScan(
			db,
			scan.backstop,
			input,
		);
		const currentCommitted = await commitUnsettledBillableGatewayScan(
			db,
			{ ...scan, backstop: undefined, calls: scan.currentCalls! },
			input,
		);
		return backstopCommitted && currentCommitted;
	}
	const cursorName =
		UNSETTLED_GATEWAY_CURSOR + (scan.isBackstop ? ":backstop" : "");
	const complete = scan.calls.length < scan.limit;
	const examined = complete
		? scan.throughRowid
		: (scan.calls.at(-1)?.rowid ?? scan.throughRowid);
	const floor =
		scan.mode === "incremental" && scan.expected
			? scan.expected.afterRowid
			: -1;
	const retry = input.failedRowids.filter(
		(rowid) => rowid - 1 > floor && rowid <= examined,
	);
	let afterRowid = retry.length > 0 ? Math.min(...retry) - 1 : examined;
	let fullSweepAt = scan.expected?.fullSweepAt ?? input.now;
	if (scan.isBackstop) {
		const finished = complete && !scan.moreAbove && retry.length === 0;
		fullSweepAt = finished ? input.now : "";
		if (finished) afterRowid = 0;
	}
	if (!scan.expected) {
		const rows = await db
			.insert(billingSettlementCursors)
			.values({
				name: cursorName,
				afterRowid,
				fullSweepAt,
				updatedAt: input.now,
			})
			.onConflictDoNothing({ target: billingSettlementCursors.name })
			.returning({ name: billingSettlementCursors.name });
		return rows.length === 1;
	}
	const rows = await db
		.update(billingSettlementCursors)
		.set({ afterRowid, fullSweepAt, updatedAt: input.now })
		.where(
			and(
				eq(billingSettlementCursors.name, cursorName),
				eq(billingSettlementCursors.afterRowid, scan.expected.afterRowid),
				eq(billingSettlementCursors.fullSweepAt, scan.expected.fullSweepAt),
			),
		)
		.returning({ name: billingSettlementCursors.name });
	return rows.length === 1;
}

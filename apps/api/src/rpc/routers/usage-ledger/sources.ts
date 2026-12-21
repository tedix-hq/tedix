/** Where a usage window's rows come from: daily rollups or raw ledger pages. */

import {
	type CostRollupResult,
	foldCostRollupDays,
	listCostRollups,
	nextUtcDay,
	previousUtcDay,
} from "@tedix/db/queries/billing/cost-rollups";
import { listOrgCallCostLedger } from "@tedix/db/queries/usage-ledger";
import type { BaseContext } from "../../orpc";
import { rollupContribution } from "./counters";
import { buildCostDrilldown, type CostPeriod } from "./drilldown";
import { normalizeLedgerRows, rollupLedgerRows } from "./normalize";
import { BILLING_LEDGER_AGGREGATION_PAGE_SIZE } from "./shared";

/**
 * Closed UTC days strictly inside the window come from fresh daily rollups,
 * or, where a day has none, from the same fold computed at read time; the
 * window's first and last day and today come from raw ledger rows. Every raw
 * row in the window lands in exactly one of the two sources, and each raw
 * range stays within a day, so no read sorts a whole busy window.
 */
export async function planUsageSources(
	db: BaseContext["db"],
	organizationId: string,
	window: { from: string; to: string },
	now: Date,
) {
	const lastClosedDay = [
		previousUtcDay(window.to.slice(0, 10)),
		previousUtcDay(now.toISOString().slice(0, 10)),
	].sort()[0] as string;
	const firstClosedDay = nextUtcDay(window.from.slice(0, 10));
	if (firstClosedDay > lastClosedDay)
		return { rollups: [], rawRanges: [{ from: window.from, to: window.to }] };

	const rollups: CostRollupResult[] = await listCostRollups(
		db,
		organizationId,
		firstClosedDay,
		lastClosedDay,
	);
	const fresh = new Set(rollups.map((row) => row.day));
	let gapStart: string | undefined;
	for (
		let day = firstClosedDay;
		day <= nextUtcDay(lastClosedDay);
		day = nextUtcDay(day)
	) {
		if (day <= lastClosedDay && !fresh.has(day)) {
			gapStart ??= day;
			continue;
		}
		if (gapStart) {
			rollups.push(
				...(await foldCostRollupDays(
					db,
					organizationId,
					gapStart,
					previousUtcDay(day),
				)),
			);
			gapStart = undefined;
		}
	}

	// The last instant of a day as a stored ISO timestamp; "~" sorts before
	// digits under non-C collations, so it cannot close a day in Postgres.
	const rawRanges: Array<{ from: string; to: string }> = [];
	const firstDayEnd = `${previousUtcDay(firstClosedDay)}T23:59:59.999Z`;
	if (window.from <= firstDayEnd)
		rawRanges.push({ from: window.from, to: firstDayEnd });
	const afterClosed = nextUtcDay(lastClosedDay);
	if (afterClosed <= window.to)
		rawRanges.push({ from: afterClosed, to: window.to });
	return { rollups, rawRanges };
}

export interface CostDrilldownFilters {
	tediId?: string;
	source?: string;
	model?: string;
	includeUnattributed: boolean;
}

/**
 * Drilldown parts for a window: closed days from daily rollups, the rest from
 * raw ledger pages. Reading every raw row of 7 or 30 days (~50k-200k for a
 * busy organization) outran the request budget.
 */
export async function loadCostDrilldownParts(
	db: BaseContext["db"],
	params: {
		organizationId: string;
		window: { from: string; to: string; days: number };
		period: CostPeriod;
		filters: CostDrilldownFilters;
		sessionLimit?: number;
	},
) {
	const { organizationId, window, period, filters, sessionLimit } = params;
	const { tediId, source, model, includeUnattributed } = filters;
	const { rollups, rawRanges } = await planUsageSources(
		db,
		organizationId,
		window,
		new Date(),
	);
	const parts = [
		buildCostDrilldown({
			rows: rollups
				.filter(
					(row) =>
						(!tediId || row.tediId === tediId) &&
						(!source || row.source === source) &&
						(!model || row.model === model || row.deployment === model) &&
						(includeUnattributed || row.sessionType !== "unattributed"),
				)
				.flatMap((row) => {
					const grain = rollupContribution(row);
					return rollupLedgerRows({
						...grain,
						inputTokens: row.inputTokens,
						outputTokens: row.outputTokens,
						cacheReadTokens: row.cacheReadTokens,
						cacheWriteTokens: row.cacheWriteTokens,
						estimatedCostUsd: row.estimatedCostUsd,
						callCount: row.callCount,
						pricedCallCount: row.pricedCallCount,
						reviewedCallCount: row.reviewedCallCount,
						reviewedTokens: row.reviewedTokens,
						reviewedCostMicros: row.reviewedCostMicros,
						retiredCallCount: row.retiredCallCount,
					});
				}),
			period,
			days: window.days,
			sessionLimit,
		}),
	];
	for (const range of rawRanges) {
		let cursor: { snapshotAt: string; id: string } | undefined;
		for (;;) {
			const ledgerRows = await listOrgCallCostLedger(db, {
				organizationId,
				from: range.from,
				to: range.to,
				...filters,
				limit: BILLING_LEDGER_AGGREGATION_PAGE_SIZE,
				cursor,
			});
			parts.push(
				buildCostDrilldown({
					rows: normalizeLedgerRows(ledgerRows),
					period,
					days: window.days,
					sessionLimit,
				}),
			);
			if (ledgerRows.length < BILLING_LEDGER_AGGREGATION_PAGE_SIZE) break;
			const last = ledgerRows.at(-1);
			if (!last) break;
			cursor = { snapshotAt: last.snapshotAt, id: last.id };
		}
	}
	return parts;
}

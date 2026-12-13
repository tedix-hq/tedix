import type { RoutingDecisionDetail } from "@tedix/api-contract/schemas/routing-mode";
import {
	buildCalibrationRows,
	calibrationGaps,
	calibrationKey,
	pickPrediction,
	planCalibrationFilings,
	type CalibrationPick,
	type CalibrationRow,
} from "@tedix/api-contract/utils/routing-calibration";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import type { DbQueryClient } from "@tedix/db/query-client";
import { createWorkItem } from "@tedix/db/queries/work-items/crud";
import {
	listOpenRoutingCalibrationKeys,
	listRoutingCalibrationAttempts,
	listRoutingCalibrationPicks,
} from "@tedix/db/queries/routing-calibration";

/**
 * Daily routing calibration. Each pick's recorded expectedSuccess is matched to
 * the settled Attempt it produced over the trailing window, grouped by
 * organization, route and kind of Work. A gap above the threshold files one
 * Work Item unless an open one already carries its key.
 */

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;

export interface RoutingCalibrationCounts extends Record<string, number> {
	orgs: number;
	rows: number;
	gaps: number;
	filed: number;
	duplicate: number;
}

function describeGap(row: CalibrationRow) {
	const points = (value: number) => `${(value * 100).toFixed(1)} points`;
	const direction = row.difference > 0 ? "above" : "below";
	return (
		`Routing calibration gap: ${row.route} on ${row.workKind} Work succeeds ` +
		`${(Math.abs(row.difference) * 100).toFixed(1)} percentage points ${direction} its predictions.\n\n` +
		`Samples: ${row.sampleCount}. Mean predicted success: ${(row.meanPrediction * 100).toFixed(1)}%. ` +
		`Actual success: ${(row.actualRate * 100).toFixed(1)}%. Difference: ${points(row.difference)}.\n\n` +
		`Review the routing picks for this route and kind of Work, and whether the expected success is too high or too low.`
	);
}

export async function runRoutingCalibration(
	db: DbQueryClient,
	env: { CORE_STORE?: string },
	now: Date,
): Promise<RoutingCalibrationCounts> {
	const counts: RoutingCalibrationCounts = {
		orgs: 0,
		rows: 0,
		gaps: 0,
		filed: 0,
		duplicate: 0,
	};
	if (isD1CoreStore(env)) return counts;
	const until = now.toISOString();
	const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString();

	const [pickRows, attempts] = await Promise.all([
		listRoutingCalibrationPicks(db, { since, until }),
		listRoutingCalibrationAttempts(db, { since, until }),
	]);
	const picks: CalibrationPick[] = [];
	for (const row of pickRows) {
		const detail =
			typeof row.detail === "string"
				? (JSON.parse(row.detail) as RoutingDecisionDetail)
				: row.detail;
		const prediction = pickPrediction(detail?.scoring ?? null);
		if (!prediction) continue;
		picks.push({
			decisionId: row.id,
			organizationId: row.organizationId,
			expectedSuccess: prediction.expectedSuccess,
			route: prediction.route,
		});
	}

	const rows = buildCalibrationRows(picks, attempts);
	const gaps = calibrationGaps(rows);
	counts.rows = rows.length;
	counts.gaps = gaps.length;
	counts.orgs = new Set(rows.map((row) => row.organizationId)).size;

	const openKeys = new Set<string>();
	for (const orgId of new Set(gaps.map((row) => row.organizationId)))
		for (const key of await listOpenRoutingCalibrationKeys(db, orgId))
			openKeys.add(key);
	const { file, duplicate } = planCalibrationFilings(gaps, openKeys);
	counts.duplicate = duplicate.length;
	for (const row of file) {
		const key = calibrationKey(row);
		await createWorkItem(db, {
			id: crypto.randomUUID(),
			orgId: row.organizationId,
			title: `Routing calibration gap: ${row.route} on ${row.workKind}`,
			description: describeGap(row),
			workKind: "other",
			metadata: {
				source: "routing-calibration",
				calibrationKey: key,
				sampleCount: row.sampleCount,
				meanPrediction: row.meanPrediction,
				actualRate: row.actualRate,
				difference: row.difference,
			},
			createdAt: until,
		});
		counts.filed++;
	}
	console.log(
		JSON.stringify({ event: "routing_calibration.run", ...counts, until }),
	);
	return counts;
}

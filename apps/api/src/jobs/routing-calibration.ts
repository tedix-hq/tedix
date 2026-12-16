import type { RoutingDecisionDetail } from "@tedix/api-contract/schemas/routing-mode";
import {
	buildCalibrationRows,
	CALIBRATION_GAP_THRESHOLD,
	calibrationGaps,
	calibrationKey,
	pickPrediction,
	planCalibrationAdjustments,
	type CalibrationPick,
	type CalibrationReportRow,
} from "@tedix/api-contract/utils/routing-calibration";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import type { DbQueryClient } from "@tedix/db/query-client";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import {
	insertRoutingCalibrationAdjustment,
	listCurrentRoutingCalibrationAdjustments,
	listOpenRoutingCalibrationProposals,
	listRoutingCalibrationAttempts,
	listRoutingCalibrationPicks,
} from "@tedix/db/queries/routing-calibration";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

/**
 * Daily routing calibration. Each pick's recorded estimate is matched to the
 * settled Attempt it produced over the trailing window, grouped by
 * organization, route and kind of Work. Where the estimates miss the measured
 * success rate, the job records an offset that Clef adds to that route's
 * estimate for that kind of Work from then on.
 *
 * Every change is a new row that keeps the previous offset and its reason.
 * Offsets are bounded, a correction whose own picks fared clearly worse than
 * the uncorrected estimates is rolled back, and one with no picks left in the
 * window is cleared. The report logs every route and kind of Work with the gap
 * that remains after the correction.
 */

const JOB_ACTOR = "routing-calibration";
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
/** Prefix of the calibration keys on Work Items the job filed before it adjusted estimates itself. */
const LEGACY_KEY_PREFIX = "routing-calibration:";

export interface RoutingCalibrationCounts extends Record<string, number> {
	orgs: number;
	rows: number;
	adjusted: number;
	rolledBack: number;
	cleared: number;
	held: number;
	/** Rows whose gap is still at least 10 points after this run. */
	gaps: number;
	/** Largest remaining gap, in percentage points. */
	maxGapPoints: number;
	proposalsClosed: number;
}

function reportLine(row: CalibrationReportRow) {
	const pct = (value: number) => Math.round(value * 1000) / 10;
	return {
		route: row.route,
		workKind: row.workKind,
		samples: row.sampleCount,
		estimate: pct(row.meanEstimate),
		offset: pct(row.offset),
		calibrated: pct(row.meanCalibrated),
		actual: pct(row.actualRate),
		gap: pct(row.gap),
		...(row.held && { held: true }),
	};
}

/** The route and kind of Work a pre-adjustment proposal named, from its calibration key. */
function legacyKey(organizationId: string, key: string | null) {
	const prefix = `${LEGACY_KEY_PREFIX}${organizationId}:`;
	if (!key?.startsWith(prefix)) return null;
	const rest = key.slice(prefix.length);
	const split = rest.lastIndexOf(":");
	if (split <= 0) return null;
	return calibrationKey({
		organizationId,
		route: rest.slice(0, split),
		workKind: rest.slice(split + 1),
	});
}

/**
 * Close the Work Items the job used to file, once the job's own correction has
 * brought that route and kind of Work under the threshold, or no picks for it
 * remain to measure. A gap the job could not close stays open for a person.
 */
async function closeCorrectedProposals(
	db: DbQueryClient,
	organizationId: string,
	report: readonly CalibrationReportRow[],
	now: string,
) {
	const open = await listOpenRoutingCalibrationProposals(db, organizationId);
	if (!open.length) return 0;
	const remaining = new Map(
		report
			.filter((row) => row.organizationId === organizationId)
			.map((row) => [calibrationKey(row), row]),
	);
	let closed = 0;
	for (const item of open) {
		const key = legacyKey(organizationId, item.key);
		const row = key ? remaining.get(key) : undefined;
		if (row && Math.abs(row.gap) >= CALIBRATION_GAP_THRESHOLD) continue;
		try {
			await cancelWorkItem(db, {
				orgId: organizationId,
				workItemId: item.id,
				expectedWorkItemVersion: item.version,
				actor: { type: "system", id: JOB_ACTOR },
				reason: row
					? `Routing calibration now corrects this estimate itself: offset ${(row.offset * 100).toFixed(1)} points, ${(Math.abs(row.gap) * 100).toFixed(1)} points from the measured rate.`
					: "Routing calibration now corrects estimates itself; this route has no settled picks left to measure.",
				cancelledAt: now,
			});
			closed++;
		} catch (error) {
			console.warn(
				JSON.stringify({
					event: "routing_calibration.proposal_close_failed",
					organizationId,
					workItemId: item.id,
					exception: safeExceptionTopology(error),
				}),
			);
		}
	}
	return closed;
}

export async function runRoutingCalibration(
	db: DbQueryClient,
	env: { CORE_STORE?: string },
	now: Date,
): Promise<RoutingCalibrationCounts> {
	const counts: RoutingCalibrationCounts = {
		orgs: 0,
		rows: 0,
		adjusted: 0,
		rolledBack: 0,
		cleared: 0,
		held: 0,
		gaps: 0,
		maxGapPoints: 0,
		proposalsClosed: 0,
	};
	if (isD1CoreStore(env)) return counts;
	const until = now.toISOString();
	const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString();

	const [pickRows, attempts, current] = await Promise.all([
		listRoutingCalibrationPicks(db, { since, until }),
		listRoutingCalibrationAttempts(db, { since, until }),
		listCurrentRoutingCalibrationAdjustments(db),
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
			...prediction,
		});
	}

	const rows = buildCalibrationRows(picks, attempts);
	const { changes, report } = planCalibrationAdjustments(rows, current, now);
	counts.rows = rows.length;
	const organizations = new Set(rows.map((row) => row.organizationId));
	counts.orgs = organizations.size;

	for (const change of changes) {
		await insertRoutingCalibrationAdjustment(db, {
			id: crypto.randomUUID(),
			organizationId: change.organizationId,
			route: change.route,
			workKind: change.workKind,
			action: change.action,
			offset: change.offset,
			previousOffset: change.previousOffset,
			sampleCount: change.sampleCount,
			meanEstimate: change.meanEstimate,
			actualRate: change.actualRate,
			reason: change.reason,
			createdAt: until,
		});
		if (change.action === "adjusted") counts.adjusted++;
		else if (change.action === "rolled_back") counts.rolledBack++;
		else counts.cleared++;
		console.log(
			JSON.stringify({ event: "routing_calibration.adjustment", ...change }),
		);
	}

	const gaps = calibrationGaps(report);
	counts.gaps = gaps.length;
	counts.held = report.filter((row) => row.held).length;
	counts.maxGapPoints = report.reduce(
		(max, row) => Math.max(max, Math.round(Math.abs(row.gap) * 1000) / 10),
		0,
	);
	for (const organizationId of organizations) {
		counts.proposalsClosed += await closeCorrectedProposals(
			db,
			organizationId,
			report,
			until,
		);
		console.log(
			JSON.stringify({
				event: "routing_calibration.report",
				organizationId,
				until,
				rows: report
					.filter((row) => row.organizationId === organizationId)
					.map(reportLine),
			}),
		);
	}
	console.log(
		JSON.stringify({ event: "routing_calibration.run", ...counts, until }),
	);
	return counts;
}

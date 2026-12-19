import type { DbClient } from "../../client";
import { getEnabledGovernedLearningCronNamesByTedi } from "./cron-darkness-governance";
import {
	type FleetCronExecutionRow,
	getFleetLatestCronExecutions,
} from "./cron-darkness-ledger";
import {
	CRON_DARKNESS_GRACE_FACTOR,
	EXPECTED_COGNITIVE_CRONS,
} from "./cron-executions";

export interface DarkCognitiveCron {
	tediId: string;
	orgId: string;
	tediSlug: string | null;
	cronName: string;
	expectedIntervalHours: number;
	/** Number of cognitive loops enabled for this tedi by policy/schedules. */
	expectedCronCount: number;
	/** Latest ledger stamp, or null when this cron never stamped at all. */
	lastStartedAt: string | null;
	lastStatus: string | null;
	/**
	 * Hours since the last stamp — or, for a never-stamped cron, hours since the
	 * tedi's oldest cognitive-cron stamp (its participation clock).
	 */
	hoursSinceLastExecution: number;
}

/**
 * A cron is dark when its latest stamp is older than 1.5× its expected
 * interval. For a never-stamped cron, measure from the tedi's oldest
 * cognitive-cron stamp: using the latest sibling stamp could hide a missing
 * daily cron indefinitely. Tedis with no stamps produce no findings because
 * the ledger can't tell whether they have started participating.
 */
export function findDarkCognitiveCronsFromLedger(
	rows: FleetCronExecutionRow[],
	nowMs: number,
	enabledCronNamesByTedi?: ReadonlyMap<string, ReadonlySet<string>>,
): DarkCognitiveCron[] {
	const expectedNames = new Set<string>(
		EXPECTED_COGNITIVE_CRONS.map((cron) => cron.name),
	);
	const byTedi = new Map<string, FleetCronExecutionRow[]>();
	for (const row of rows) {
		if (!expectedNames.has(row.cronName)) continue;
		const list = byTedi.get(row.tediId) ?? [];
		list.push(row);
		byTedi.set(row.tediId, list);
	}

	const dark: DarkCognitiveCron[] = [];
	for (const tediRows of byTedi.values()) {
		const first = tediRows[0]!;
		const enabledCronNames =
			enabledCronNamesByTedi?.get(first.tediId) ?? expectedNames;
		if (enabledCronNames.size === 0) continue;
		// Participation clock: how long this tedi has been stamping ANY
		// cognitive cron — the reference for never-stamped inference.
		const participationMs = Math.min(
			...tediRows.map((row) => new Date(row.firstStartedAt).getTime()),
		);
		for (const cron of EXPECTED_COGNITIVE_CRONS) {
			if (!enabledCronNames.has(cron.name)) continue;
			const graceMs =
				cron.intervalHours * CRON_DARKNESS_GRACE_FACTOR * 60 * 60 * 1000;
			const row = tediRows.find((item) => item.cronName === cron.name);
			const referenceMs = row
				? new Date(row.startedAt).getTime()
				: participationMs;
			const elapsedMs = nowMs - referenceMs;
			if (elapsedMs <= graceMs) continue;
			dark.push({
				tediId: first.tediId,
				orgId: first.orgId,
				tediSlug: first.tediSlug,
				cronName: cron.name,
				expectedIntervalHours: cron.intervalHours,
				expectedCronCount: enabledCronNames.size,
				lastStartedAt: row?.startedAt ?? null,
				lastStatus: row?.status ?? null,
				hoursSinceLastExecution:
					Math.round((elapsedMs / (60 * 60 * 1000)) * 10) / 10,
			});
		}
	}
	return dark;
}

/**
 * Cognitive crons overdue past 1.5× their expected interval, per active tedi,
 * based on the WS0 execution ledger. Optional org scoping; fleet-wide default.
 */
export async function findDarkCognitiveCrons(
	db: DbClient,
	options: { orgId?: string; now?: number } = {},
): Promise<DarkCognitiveCron[]> {
	const rows = await getFleetLatestCronExecutions(db, options);
	const enabledCronNamesByTedi =
		await getEnabledGovernedLearningCronNamesByTedi(db, rows);
	return findDarkCognitiveCronsFromLedger(
		rows,
		options.now ?? Date.now(),
		enabledCronNamesByTedi,
	);
}

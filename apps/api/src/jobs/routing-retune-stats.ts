import type { DbQueryClient } from "@tedix/db/query-client";
import {
	summarizeWorkAttemptOutcomes,
	type WorkAttemptOutcomeSummaryRow,
} from "@tedix/db/queries/work-items/attempt-outcomes";
import type { WorkAttemptOutcomeRow } from "@tedix/db/schema/work-attempts";

export const TUNE_DAYS = 30;

export function summarizeRetuneOutcomes(
	db: DbQueryClient,
	params: Parameters<typeof summarizeWorkAttemptOutcomes>[1],
) {
	return summarizeWorkAttemptOutcomes(db, {
		...params,
		excludeInfrastructure: true,
	});
}

interface ToolTally {
	attempts: number;
	succeeded: number;
	/** Committed or estimated spend over priced succeeded Attempts. */
	costMicros: number;
	/** Succeeded Attempts whose spend is fully reported. */
	priced: number;
	/** Wall time over succeeded Attempts. */
	wallMs: number;
}

export interface ToolStats {
	attempts: number;
	succeeded: number;
	successRate: number;
	costPerSuccessUsd: number | null;
	timePerSuccessMs: number | null;
}

const tallyFrom = (row: WorkAttemptOutcomeSummaryRow): ToolTally => ({
	attempts: row.attempts,
	succeeded: row.succeeded,
	costMicros:
		row.costPerSuccessMicros === null
			? 0
			: row.costPerSuccessMicros * row.succeeded,
	priced: row.costPerSuccessMicros === null ? 0 : row.succeeded,
	wallMs: (row.timePerSuccessMs ?? 0) * row.succeeded,
});

function mergeTally(a: ToolTally, b: ToolTally): ToolTally {
	return {
		attempts: a.attempts + b.attempts,
		succeeded: a.succeeded + b.succeeded,
		costMicros: a.costMicros + b.costMicros,
		priced: a.priced + b.priced,
		wallMs: a.wallMs + b.wallMs,
	};
}

function statsOf(tally: ToolTally): ToolStats {
	return {
		attempts: tally.attempts,
		succeeded: tally.succeeded,
		successRate: tally.attempts ? tally.succeeded / tally.attempts : 0,
		costPerSuccessUsd:
			tally.succeeded > 0 && tally.priced === tally.succeeded
				? tally.costMicros / tally.succeeded / 1_000_000
				: null,
		timePerSuccessMs:
			tally.succeeded > 0 ? tally.wallMs / tally.succeeded : null,
	};
}

function tallyByTool(rows: readonly WorkAttemptOutcomeSummaryRow[]) {
	const perTool = new Map<string, ToolTally>();
	for (const row of rows) {
		if (!row.tool) continue;
		const tally = tallyFrom(row);
		const prior = perTool.get(row.tool);
		perTool.set(row.tool, prior ? mergeTally(prior, tally) : tally);
	}
	return perTool;
}

function statsByTool(tallies: ReadonlyMap<string, ToolTally>) {
	const perTool = new Map<string, ToolStats>();
	for (const [tool, tally] of tallies) perTool.set(tool, statsOf(tally));
	return perTool;
}

export function toolStatsFromRows(
	rows: readonly WorkAttemptOutcomeSummaryRow[],
) {
	return statsByTool(tallyByTool(rows));
}

/** Per-tool tallies for the (size, risk) scope a rule names, cached per pair. */
export function ruleStatsQueries(
	db: DbQueryClient,
	organizationId: string,
	since: string,
	until: string,
) {
	const cache = new Map<string, Promise<Map<string, ToolTally>>>();
	const fetch = (size: string | null, risk: string | null) => {
		const key = `${size ?? ""}${risk ?? ""}`;
		let pending = cache.get(key);
		if (!pending) {
			pending = summarizeRetuneOutcomes(db, {
				orgId: organizationId,
				size: size ?? undefined,
				riskLevel: (risk ?? undefined) as
					| WorkAttemptOutcomeRow["riskLevel"]
					| undefined,
				since,
				until,
				limit: 1000,
			}).then((summary) => tallyByTool(summary.rows));
			cache.set(key, pending);
		}
		return pending;
	};
	return async (rule: { sizes: string[]; risks: string[] }) => {
		const sizes: (string | null)[] = rule.sizes.length ? rule.sizes : [null];
		const risks: (string | null)[] = rule.risks.length ? rule.risks : [null];
		const merged = new Map<string, ToolTally>();
		for (const size of sizes)
			for (const risk of risks)
				for (const [tool, tally] of await fetch(size, risk)) {
					const prior = merged.get(tool);
					merged.set(tool, prior ? mergeTally(prior, tally) : tally);
				}
		return statsByTool(merged);
	};
}

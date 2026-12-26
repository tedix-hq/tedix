/** Model outcome summaries and read limiting for agent usage. */

import type { WorkAttemptOutcomeSummaryRow } from "@tedix/db/queries/work-items/attempt-outcomes";

/** Fold the per-kind, tool and effort outcome rows into one row per model. */
export function summarizeModelOutcomes(rows: WorkAttemptOutcomeSummaryRow[]) {
	const models = new Map<
		string | null,
		{
			attempts: number;
			succeeded: number;
			successCostMicros: number;
			unpricedSuccess: boolean;
		}
	>();
	for (const row of rows) {
		const model = models.get(row.model) ?? {
			attempts: 0,
			succeeded: 0,
			successCostMicros: 0,
			unpricedSuccess: false,
		};
		model.attempts += row.attempts;
		model.succeeded += row.succeeded;
		if (row.succeeded > 0) {
			if (row.costPerSuccessMicros === null) model.unpricedSuccess = true;
			else model.successCostMicros += row.costPerSuccessMicros * row.succeeded;
		}
		models.set(row.model, model);
	}
	return [...models]
		.map(([model, row]) => ({
			model,
			attempts: row.attempts,
			succeeded: row.succeeded,
			successRate: row.succeeded / row.attempts,
			costPerSuccessUsd:
				row.succeeded > 0 && !row.unpricedSuccess
					? row.successCostMicros / row.succeeded / 1_000_000
					: null,
		}))
		.sort(
			(a, b) =>
				b.attempts - a.attempts || (a.model ?? "").localeCompare(b.model ?? ""),
		);
}

export function limitDbReads(slots: number) {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async <T>(read: () => Promise<T>): Promise<T> => {
		if (active < slots) active++;
		else await new Promise<void>((start) => waiting.push(start));
		try {
			return await read();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else active--;
		}
	};
}

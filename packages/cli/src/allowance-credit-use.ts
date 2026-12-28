import type { CreditUseWithHeadroom } from "@tedix/api-contract/schemas/allowance-forecast";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "credit-headroom.state";
const DAY_MS = 86_400_000;

/**
 * `windows` had headroom on a comparable subscription route; `belowMargin`
 * only on routes below the success margin. A pick with none omits `belowMargin`.
 */
type Entry = {
	at: number;
	windows: string[];
	belowMargin?: string[];
	costUsd: number;
};

const windowList = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

function read(directory: string): Entry[] {
	try {
		const rows = JSON.parse(readFileSync(join(directory, FILE), "utf8"));
		return Array.isArray(rows)
			? rows.filter(
					(row): row is Entry =>
						typeof row?.at === "number" &&
						windowList(row.windows) &&
						(row.belowMargin === undefined || windowList(row.belowMargin)) &&
						typeof row.costUsd === "number",
				)
			: [];
	} catch {
		return [];
	}
}

const bounded = (windows: readonly string[]) =>
	windows.slice(0, 16).map((window) => window.slice(0, 200));

/** Remember a metered pick made while a subscription window still had spendable allowance. */
export function recordCreditUseWithHeadroom(
	directory: string,
	now: number,
	pick: {
		windows: readonly string[];
		belowMargin?: readonly string[];
		costUsd: number | null;
	},
) {
	const rows = read(directory).filter(
		(row) => row.at <= now && now - row.at < DAY_MS,
	);
	rows.push({
		at: now,
		windows: bounded(pick.windows),
		...(pick.belowMargin?.length
			? { belowMargin: bounded(pick.belowMargin) }
			: {}),
		costUsd: Math.max(0, pick.costUsd ?? 0),
	});
	try {
		const path = join(directory, FILE);
		writeFileSync(`${path}.tmp`, JSON.stringify(rows.slice(-1000)), {
			mode: 0o600,
		});
		renameSync(`${path}.tmp`, path);
	} catch {
		/* A briefing count is not worth failing a dispatch over. */
	}
}

/**
 * The trailing day's metered picks made while subscription allowance was
 * spendable: avoidable when a comparable route had it, below margin when only
 * routes below the success margin did.
 */
export function creditUseWithHeadroom(
	directory: string,
	now: number,
): CreditUseWithHeadroom {
	const rows = read(directory).filter(
		(row) => row.at <= now && now - row.at < DAY_MS,
	);
	const byWindow: CreditUseWithHeadroom["byWindow"] = {};
	const entry = (window: string) => {
		if (!byWindow[window] && Object.keys(byWindow).length >= 16)
			return undefined;
		return (byWindow[window] ??= {
			picks: 0,
			estimatedCostUsd: 0,
			belowMarginPicks: 0,
			belowMarginCostUsd: 0,
		});
	};
	let picks = 0;
	let cost = 0;
	let belowMarginPicks = 0;
	let belowMarginCost = 0;
	for (const row of rows) {
		if (row.windows.length) {
			picks += 1;
			cost += row.costUsd;
		} else if (row.belowMargin?.length) {
			belowMarginPicks += 1;
			belowMarginCost += row.costUsd;
		}
		for (const window of new Set(row.windows)) {
			const counts = entry(window);
			if (!counts) continue;
			counts.picks += 1;
			counts.estimatedCostUsd += row.costUsd;
		}
		for (const window of new Set(row.belowMargin)) {
			const counts = entry(window);
			if (!counts) continue;
			counts.belowMarginPicks! += 1;
			counts.belowMarginCostUsd! += row.costUsd;
		}
	}
	const cents = (value: number) => Math.round(value * 100) / 100;
	for (const counts of Object.values(byWindow)) {
		counts.estimatedCostUsd = cents(counts.estimatedCostUsd);
		counts.belowMarginCostUsd = cents(counts.belowMarginCostUsd ?? 0);
	}
	return {
		since: new Date(now - DAY_MS).toISOString(),
		picks,
		estimatedCostUsd: cents(cost),
		belowMarginPicks,
		belowMarginCostUsd: cents(belowMarginCost),
		byWindow,
	};
}

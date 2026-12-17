import type { CreditUseWithHeadroom } from "@tedix/api-contract/schemas/allowance-forecast";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FILE = "credit-headroom.state";
const DAY_MS = 86_400_000;

type Entry = { at: number; windows: string[]; costUsd: number };

function read(directory: string): Entry[] {
	try {
		const rows = JSON.parse(readFileSync(join(directory, FILE), "utf8"));
		return Array.isArray(rows)
			? rows.filter(
					(row): row is Entry =>
						typeof row?.at === "number" &&
						Array.isArray(row.windows) &&
						typeof row.costUsd === "number",
				)
			: [];
	} catch {
		return [];
	}
}

/** Remember a credit pick made while a subscription window still had spendable allowance. */
export function recordCreditUseWithHeadroom(
	directory: string,
	now: number,
	pick: { windows: readonly string[]; costUsd: number | null },
) {
	const rows = read(directory).filter((row) => now - row.at < DAY_MS);
	rows.push({
		at: now,
		windows: pick.windows.slice(0, 16).map((window) => window.slice(0, 200)),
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

/** The trailing day's credit picks made while subscription allowance was spendable. */
export function creditUseWithHeadroom(
	directory: string,
	now: number,
): CreditUseWithHeadroom {
	const rows = read(directory).filter(
		(row) => row.at <= now && now - row.at < DAY_MS,
	);
	const byWindow: CreditUseWithHeadroom["byWindow"] = {};
	for (const row of rows)
		for (const window of new Set(row.windows)) {
			if (!byWindow[window] && Object.keys(byWindow).length >= 16) continue;
			const entry = (byWindow[window] ??= { picks: 0, estimatedCostUsd: 0 });
			entry.picks += 1;
			entry.estimatedCostUsd += row.costUsd;
		}
	const cents = (value: number) => Math.round(value * 100) / 100;
	for (const entry of Object.values(byWindow))
		entry.estimatedCostUsd = cents(entry.estimatedCostUsd);
	return {
		since: new Date(now - DAY_MS).toISOString(),
		picks: rows.length,
		estimatedCostUsd: cents(rows.reduce((sum, row) => sum + row.costUsd, 0)),
		byWindow,
	};
}

import type {
	AgentUsage,
	AgentUsageSummary,
} from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName } from "@tedix/api-contract/utils/agent-harness-name";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";

type Group = AgentUsage["groups"][number];
type Totals = AgentUsageSummary["total"];

export function usageTotals(groups: Group[]) {
	let runs = 0;
	let priced = 0;
	let cost = 0;
	let tokens = 0;
	let measured = false;
	for (const row of groups) {
		runs += row.runs;
		if (row.costUsd !== null) {
			priced += row.runs;
			cost += row.costUsd;
		}
		measured ||= row.input !== null || row.output !== null;
		tokens += (row.input ?? 0) + (row.output ?? 0);
	}
	return {
		runs,
		unpricedRuns: runs - priced,
		tokens: measured ? tokens : null,
		costUsd: priced ? cost : null,
	};
}

function withCredits(
	groups: Group[],
	credits: number,
	usdPerCredit: number | null,
): Totals {
	const row = usageTotals(groups);
	const creditsUsd =
		usdPerCredit === null || credits === 0 ? null : credits * usdPerCredit;
	const modelUsd = groups.reduce(
		(sum, group) =>
			sum +
			(group.costUsd ?? 0) -
			(usdPerCredit === null ? 0 : (group.creditBackedCostUsd ?? 0)),
		0,
	);
	return {
		...row,
		credits,
		creditsUsd,
		estimatedUsd:
			row.costUsd === null && creditsUsd === null
				? null
				: Math.max(0, modelUsd) + (creditsUsd ?? 0),
	};
}

function groupBy<Key>(groups: Group[], keyOf: (row: Group) => Key) {
	const out = new Map<Key, Group[]>();
	for (const row of groups) {
		const key = keyOf(row);
		const rows = out.get(key);
		if (rows) rows.push(row);
		else out.set(key, [row]);
	}
	return out;
}

const byCost = (a: { costUsd: number | null }, b: { costUsd: number | null }) =>
	(b.costUsd ?? -1) - (a.costUsd ?? -1);

/**
 * Totals `groups` and `credits` the way /usage does: harnesses by agent name,
 * models across harnesses, and every UTC day (hour for 24h) in the window.
 */
export function summarizeAgentUsage(input: {
	from: string;
	to: string;
	hourly: boolean;
	groups: Group[];
	credits: AgentUsage["credits"];
	creditFx: AgentUsage["creditFx"];
}): AgentUsageSummary {
	const usdPerCredit = input.creditFx
		? (CREDIT_VALUE_EUR_MICROS * input.creditFx.microUsdPerEur) / 1e12
		: null;
	const keyOf = (bucket: string) => bucket.slice(0, input.hourly ? 13 : 10);
	const creditsByBucket = new Map<string, number>();
	for (const row of input.credits) {
		const key = keyOf(row.bucket);
		creditsByBucket.set(key, (creditsByBucket.get(key) ?? 0) + row.credits);
	}
	const groupsByBucket = groupBy(input.groups, (row) => keyOf(row.bucket));
	const buckets = new Set<string>();
	const step = input.hourly ? 3_600_000 : 86_400_000;
	for (
		let ms = Math.floor(Date.parse(input.from) / step) * step;
		ms < Date.parse(input.to);
		ms += step
	)
		buckets.add(keyOf(new Date(ms).toISOString()));
	for (const key of [...groupsByBucket.keys(), ...creditsByBucket.keys()])
		buckets.add(key);
	const creditCount = input.credits.reduce((sum, row) => sum + row.credits, 0);
	return {
		harnesses: Array.from(
			groupBy(input.groups, (row) => agentHarnessName(row.harness)),
			([harness, groups]) => ({ harness, ...usageTotals(groups) }),
		).sort((a, b) => byCost(a, b) || a.harness.localeCompare(b.harness)),
		models: Array.from(
			groupBy(input.groups, (row) => row.model),
			([model, groups]) => ({ model, ...usageTotals(groups) }),
		).sort(
			(a, b) => byCost(a, b) || (a.model ?? "").localeCompare(b.model ?? ""),
		),
		trend: [...buckets].sort().map((bucket) => ({
			bucket,
			...withCredits(
				groupsByBucket.get(bucket) ?? [],
				creditsByBucket.get(bucket) ?? 0,
				usdPerCredit,
			),
		})),
		total: withCredits(input.groups, creditCount, usdPerCredit),
	};
}

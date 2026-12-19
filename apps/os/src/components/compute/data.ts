import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";

export const creditsName = "Tedix credits";

export function totals(groups: AgentUsage["groups"]) {
	let runs = 0;
	let priced = 0;
	let cost = 0;
	let input = 0;
	let output = 0;
	let cached = 0;
	let pricedTokens = 0;
	let pricedTokensKnown = true;
	let cacheEligibleInput = 0;
	let measured = false;
	for (const row of groups) {
		runs += row.runs;
		if (row.costUsd !== null) {
			priced += row.runs;
			cost += row.costUsd;
			pricedTokensKnown &&= row.input !== null && row.output !== null;
			pricedTokens += (row.input ?? 0) + (row.output ?? 0);
		}
		measured ||= row.input !== null || row.output !== null;
		input += row.input ?? 0;
		output += row.output ?? 0;
		cached += row.cached ?? 0;
		cacheEligibleInput += row.cacheEligibleInput ?? 0;
	}
	return {
		runs,
		priced,
		input,
		output,
		cached,
		cost: priced ? cost : null,
		costPerMillion:
			pricedTokensKnown && pricedTokens > 0
				? (cost * 1_000_000) / pricedTokens
				: null,
		tokens: measured ? input + output : null,
		cachedShare: cacheEligibleInput > 0 ? cached / cacheEligibleInput : null,
	};
}

export const MODEL_NOT_REPORTED = "Model not reported";

export function groupBy<Key, Row>(
	rows: readonly Row[],
	keyOf: (row: Row) => Key,
) {
	const groups = new Map<Key, Row[]>();
	for (const row of rows) {
		const key = keyOf(row);
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}
	return groups;
}

export function byModel(groups: AgentUsage["groups"], showCost: boolean) {
	const models = groupBy(groups, (row) => row.model);
	return Array.from(models, ([model, rows]) => ({
		model,
		rows,
		...totals(rows),
	})).sort(
		(a, b) =>
			(showCost
				? (b.cost ?? -1) - (a.cost ?? -1)
				: (b.tokens ?? -1) - (a.tokens ?? -1)) ||
			(a.model ?? "").localeCompare(b.model ?? ""),
	);
}

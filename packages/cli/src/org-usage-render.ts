import type {
	BillingLedgerOutput,
	CostDrilldownOutput,
	OrgUsageOutput,
} from "@tedix/api-contract/contracts/org-usage";
import type { BillingDailyUsage } from "@tedix/api-contract/schemas/billing";
import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName } from "@tedix/api-contract/utils/agent-harness-name";
import { usageTable as table } from "./usage";

export function orgUsageHelp(): string {
	return [
		"tedix usage — organization usage and billing",
		"",
		"  tedix usage summary [--period <24h|7d|30d>] [--json]",
		"        Show totals and usage by tedi. Default command and period 30d.",
		"  tedix usage cost [--period <24h|7d|30d>] [--tedi <id>] [--source <source>] [--model <model>] [--limit <n>] [--json]",
		"        Show cost by tedi. The period defaults to 7d and the session limit to 50 (max 500).",
		"  tedix usage ledger [--period <24h|7d|30d>] [--tedi <id>] [--source <source>] [--model <model>] [--limit <n>] [--json]",
		"        Show the newest billing rows. The period defaults to 7d and the row limit to 200 (max 1000).",
		"  tedix usage daily [--period <month|7d|30d>] [--json]",
		"        Show the credits used each day, and the share of the monthly credit allowance used by AI, tool runs and tools. The period defaults to month. Needs platform:admin.",
		"  tedix usage agents [--period <24h|7d|30d|90d>] [--json]",
		"        Show coding agent runs, tokens, estimated cost, unpriced runs and cost per success by agent and by model, then the Work that cost more than its estimate, as on the Compute page. The period defaults to 7d.",
		"  tedix usage codemode [--period <24h|7d|30d>] [--json]",
		"        Show Code Mode calls by namespace and top tool, plus execution totals. The period defaults to 7d.",
	].join("\n");
}

function cost(value: number | null): string {
	return value === null ? "unknown" : String(value);
}

export function renderSummary(value: OrgUsageOutput): string {
	const rows = value.tediBreakdown.map((row) => [
		row.tediName || row.tediSlug || row.tediId,
		String(row.totalTokens),
		cost(row.estimatedCostUsd),
	]);
	rows.push([
		"Total",
		String(value.totals.totalTokens),
		cost(value.totals.estimatedCostUsd),
	]);
	return table(["Tedi", "Tokens", "Estimated USD"], rows);
}

export function renderCost(value: CostDrilldownOutput): string {
	const rows = value.byTedi.map((row) => [
		row.label,
		String(row.totalTokens),
		cost(row.totalCostUsd),
		String(row.billableCostUsd),
	]);
	rows.push([
		"Total",
		String(value.totals.totalTokens),
		cost(value.totals.estimatedCostUsd),
		String(value.totals.billableCostUsd),
	]);
	return table(["Tedi", "Tokens", "Estimated USD", "Billable USD"], rows);
}

export function renderDaily(value: BillingDailyUsage): string {
	if (!value.length) return "No credit usage in this period.";
	return table(
		["Day", "AI %", "Tool runs %", "Tools %", "Credits"],
		value.map((row) => [
			row.day,
			String(row.aiPercent),
			String(row.toolRunPercent),
			String(row.toolPercent),
			String(row.aiCredits + row.toolRunCredits + row.toolCredits),
		]),
	);
}

export function renderLedger(value: BillingLedgerOutput): string {
	const rows = value.rows.map((row) => [
		row.snapshotAt,
		row.tediName || row.tediSlug || row.tediId,
		row.source,
		row.model,
		String(row.totalTokens),
		cost(row.estimatedCostUsd),
	]);
	const count = `Showing ${value.pagination.returnedRows} of ${value.pagination.totalRows} billing rows.`;
	if (!rows.length) return count;
	return `${table(["Time (UTC)", "Tedi", "Source", "Model", "Tokens", "Estimated USD"], rows)}\n${count}`;
}

interface AgentUsageRow {
	runs: number;
	unpricedRuns: number;
	/** Input plus output tokens; null when no run in the row measured tokens. */
	tokens: number | null;
	/** Summed estimate of the priced runs; null when no run is priced. */
	costUsd: number | null;
}

function agentUsageTotals(groups: AgentUsage["groups"]): AgentUsageRow {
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

function groupRows<Key>(
	rows: AgentUsage["groups"],
	keyOf: (row: AgentUsage["groups"][number]) => Key,
) {
	const groups = new Map<Key, AgentUsage["groups"]>();
	for (const row of rows) {
		const key = keyOf(row);
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	return Array.from(groups, ([key, group]) => ({
		key,
		...agentUsageTotals(group),
	}));
}

const byCost = (a: AgentUsageRow, b: AgentUsageRow) =>
	(b.costUsd ?? -1) - (a.costUsd ?? -1);

/** Groups `billing.get_agent_usage` the way the OS Compute page does. */
export function summarizeAgentUsage(
	period: string,
	usage: AgentUsage,
	titles: Record<string, string | null> = {},
) {
	const outcomes = new Map(usage.modelOutcomes.map((row) => [row.model, row]));
	return {
		period,
		from: usage.from,
		to: usage.to,
		agents: groupRows(usage.groups, (row) => agentHarnessName(row.harness))
			.sort((a, b) => byCost(a, b) || a.key.localeCompare(b.key))
			.map(({ key, ...row }) => ({ agent: key, ...row })),
		models: groupRows(usage.groups, (row) => row.model)
			.sort((a, b) => byCost(a, b) || (a.key ?? "").localeCompare(b.key ?? ""))
			.map(({ key, ...row }) => {
				const outcome = outcomes.get(key);
				return {
					model: key,
					...row,
					settledAttempts: outcome?.attempts ?? 0,
					successRate: outcome?.successRate ?? null,
					costPerSuccessUsd: outcome?.costPerSuccessUsd ?? null,
				};
			}),
		total: agentUsageTotals(usage.groups),
		overEstimate: usage.overEstimate.map((row) => ({
			workItemId: row.workItemId,
			title: titles[row.workItemId] ?? null,
			expectedUsd: row.expectedUsd,
			actualUsd: row.actualUsd,
			ratio: row.actualUsd / row.expectedUsd,
		})),
	};
}

function renderOverEstimate(
	rows: ReturnType<typeof summarizeAgentUsage>["overEstimate"],
) {
	if (!rows.length)
		return "Over estimate\nNo Work cost more than its estimate.";
	return [
		"Over estimate",
		table(
			["Work", "Title", "Estimated USD", "Actual USD", "Ratio"],
			rows.map((row) => [
				row.workItemId.slice(0, 8),
				row.title ?? "—",
				usd(row.expectedUsd),
				usd(row.actualUsd),
				`${row.ratio.toFixed(1)}x`,
			]),
		),
	].join("\n");
}

function usd(value: number | null): string {
	return value === null ? "—" : `$${value.toFixed(2)}`;
}

function usageCells(row: AgentUsageRow): string[] {
	return [
		String(row.runs),
		row.tokens === null ? "—" : String(row.tokens),
		usd(row.costUsd),
		String(row.unpricedRuns),
	];
}

export function renderAgentUsage(
	value: ReturnType<typeof summarizeAgentUsage>,
) {
	const heading = `Coding agent usage, ${value.from} to ${value.to} (${value.period})`;
	if (!value.total.runs) {
		return [
			heading,
			"No agent runs in this period.",
			"",
			renderOverEstimate(value.overEstimate),
		].join("\n");
	}
	const columns = ["Runs", "Tokens", "Estimated USD", "Unpriced runs"];
	const total = ["Total", ...usageCells(value.total)];
	return [
		heading,
		"",
		table(
			["Agent", ...columns],
			[...value.agents.map((row) => [row.agent, ...usageCells(row)]), total],
		),
		"",
		table(
			["Model", ...columns, "Success rate", "Cost per success"],
			[
				...value.models.map((row) => [
					row.model ?? "Unknown model",
					...usageCells(row),
					row.successRate === null
						? "—"
						: `${Math.round(row.successRate * 100)}% of ${row.settledAttempts}`,
					usd(row.costPerSuccessUsd),
				]),
				total,
			],
		),
		"",
		"Estimated USD sums priced runs only. Success rate and cost per success cover settled Work Attempts.",
		"",
		renderOverEstimate(value.overEstimate),
	].join("\n");
}

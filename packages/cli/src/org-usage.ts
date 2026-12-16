import type {
	BillingLedgerOutput,
	CostDrilldownOutput,
	OrgUsageOutput,
} from "@tedix/api-contract/contracts/org-usage";
import {
	type BillingDailyUsage,
	BillingDailyUsageSchema,
} from "@tedix/api-contract/schemas/billing";
import { type AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName } from "@tedix/api-contract/utils/agent-harness-name";
import { z } from "zod";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import type { GatewayProjectionClient } from "./gateway-projection";
import { runCodemodeUsage, usageTable as table } from "./usage";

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
		"        Show each day's share of the monthly credit allowance used by AI, tool runs and tools. The period defaults to month. Needs platform:admin.",
		"  tedix usage agents [--period <24h|7d|30d|90d>] [--json]",
		"        Show coding agent runs, tokens, estimated cost, unpriced runs and cost per success by agent and by model, then the Work that cost more than its estimate, as on the Compute page. The period defaults to 7d.",
		"  tedix usage codemode [--period <24h|7d|30d>] [--json]",
		"        Show Code Mode calls by namespace and top tool, plus execution totals. The period defaults to 7d.",
	].join("\n");
}

const CALLABLES = {
	summary: "organizations.get_org_usage",
	cost: "organizations.get_cost_drilldown",
	ledger: "organizations.get_billing_ledger",
} as const;

interface UsageOptions {
	json: boolean;
	period?: string;
	tediId?: string;
	source?: string;
	model?: string;
	limit?: number;
}

function cost(value: number | null): string {
	return value === null ? "unknown" : String(value);
}

function renderSummary(value: OrgUsageOutput): string {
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

function renderCost(value: CostDrilldownOutput): string {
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

const dailyUsageResultSchema = z.object({ data: BillingDailyUsageSchema });

function renderDaily(value: BillingDailyUsage): string {
	if (!value.length) return "No credit usage in this period.";
	return table(
		["Day", "AI %", "Tool runs %", "Tools %"],
		value.map((row) => [
			row.day,
			String(row.aiPercent),
			String(row.toolRunPercent),
			String(row.toolPercent),
		]),
	);
}

async function runDailyUsage(
	client: GatewayProjectionClient,
	options: UsageOptions,
): Promise<string> {
	const { period, tediId, source, model, limit } = options;
	if (period !== undefined && !["month", "7d", "30d"].includes(period)) {
		throw new Error("--period must be month, 7d or 30d for usage daily");
	}
	if ([tediId, source, model, limit].some((value) => value !== undefined)) {
		throw new Error("usage daily only accepts --period and --json");
	}
	const program = `async () => await billing.get_daily_usage({ window: ${JSON.stringify(period ?? "month")} })`;
	const result = await resolveCodeResult(
		(page) => client.runCode(page),
		await client.runCode(program),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const parsed = dailyUsageResultSchema.safeParse(result.value);
	if (!parsed.success) {
		throw new Error("The gateway returned an unexpected usage daily result");
	}
	const { data: value } = parsed.data;
	return options.json ? JSON.stringify(value, null, 2) : renderDaily(value);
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

function renderAgentUsage(value: ReturnType<typeof summarizeAgentUsage>) {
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

async function runAgentUsage(
	client: GatewayProjectionClient,
	options: UsageOptions,
): Promise<string> {
	const { tediId, source, model, limit } = options;
	const period = options.period ?? "7d";
	if (!["24h", "7d", "30d", "90d"].includes(period)) {
		throw new Error("--period must be 24h, 7d, 30d or 90d for usage agents");
	}
	if ([tediId, source, model, limit].some((value) => value !== undefined)) {
		throw new Error("usage agents only accepts --period and --json");
	}
	// Titles come from the Work rows; a Work the caller cannot read keeps a null title.
	const program = `async () => {
		const usage = await billing.get_agent_usage({ period: ${JSON.stringify(period)} });
		const titles = {};
		await Promise.all((usage?.overEstimate ?? []).map(async ({ workItemId }) => {
			try {
				const item = await work.get_work_items_by_id({ id: workItemId });
				titles[workItemId] = item?.workItem?.title ?? null;
			} catch {
				titles[workItemId] = null;
			}
		}));
		return { usage, titles };
	}`;
	const result = await resolveCodeResult(
		(page) => client.runCode(page),
		await client.runCode(program),
	);
	const failures = result.failures?.filter(
		(failure) => failure.tool !== "work.get_work_items_by_id",
	);
	if (failures?.length) throw new Error(innerFailureMessage(failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const { usage: value, titles } = (result.value ?? {}) as {
		usage?: AgentUsage | null;
		titles?: Record<string, string | null>;
	};
	if (
		!Array.isArray(value?.groups) ||
		!Array.isArray(value.modelOutcomes) ||
		!Array.isArray(value.overEstimate)
	) {
		throw new Error("The gateway returned an unexpected usage agents result");
	}
	const summary = summarizeAgentUsage(period, value, titles);
	return options.json
		? JSON.stringify(summary, null, 2)
		: renderAgentUsage(summary);
}

function renderLedger(value: BillingLedgerOutput): string {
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

export async function runOrgUsageCommand(
	client: GatewayProjectionClient,
	positionals: string[],
	options: UsageOptions,
): Promise<string> {
	const [verb = "summary", extra] = positionals;
	if (
		extra !== undefined ||
		(verb !== "summary" &&
			verb !== "cost" &&
			verb !== "ledger" &&
			verb !== "daily" &&
			verb !== "agents" &&
			verb !== "codemode")
	) {
		throw new Error(
			"Usage: tedix usage [summary|cost|ledger|daily|agents|codemode] (see tedix usage --help)",
		);
	}
	if (verb === "daily") return runDailyUsage(client, options);
	if (verb === "agents") return runAgentUsage(client, options);
	const { period, tediId, source, model, limit } = options;
	if (verb === "codemode") {
		if ([tediId, source, model, limit].some((value) => value !== undefined)) {
			throw new Error("usage codemode only accepts --period and --json");
		}
		return runCodemodeUsage(client, options);
	}
	if (
		period !== undefined &&
		period !== "24h" &&
		period !== "7d" &&
		period !== "30d"
	) {
		throw new Error("--period must be 24h, 7d or 30d");
	}
	if (
		verb === "summary" &&
		[tediId, source, model, limit].some((value) => value !== undefined)
	) {
		throw new Error(
			"--tedi, --source, --model and --limit require usage cost or usage ledger",
		);
	}
	const maxLimit = verb === "cost" ? 500 : 1000;
	if (
		limit !== undefined &&
		(!Number.isInteger(limit) || limit < 1 || limit > maxLimit)
	) {
		throw new Error(`--limit must be an integer from 1 to ${maxLimit}`);
	}
	const input = {
		period,
		tediId,
		source,
		model,
		[verb === "cost" ? "sessionLimit" : "limit"]: limit,
	};
	const program = `async () => { const { organizationId } = await codemode.__runtime(); return await ${CALLABLES[verb]}({ ...${JSON.stringify(input)}, organizationId }); }`;
	const result = await resolveCodeResult(
		(page) => client.runCode(page),
		await client.runCode(program),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));

	const value = result.value as
		| OrgUsageOutput
		| CostDrilldownOutput
		| BillingLedgerOutput
		| null;
	if (!value?.totals) throw new Error("The gateway returned no usage totals");
	if (verb === "summary" && "tediBreakdown" in value) {
		return options.json ? JSON.stringify(value, null, 2) : renderSummary(value);
	}
	if (verb === "cost" && "byTedi" in value) {
		return options.json ? JSON.stringify(value, null, 2) : renderCost(value);
	}
	if (verb === "ledger" && "rows" in value) {
		return options.json ? JSON.stringify(value, null, 2) : renderLedger(value);
	}
	throw new Error(`The gateway returned an unexpected usage ${verb} result`);
}

import type {
	BillingLedgerOutput,
	CostDrilldownOutput,
	OrgUsageOutput,
} from "@tedix/api-contract/contracts/org-usage";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import type { GatewayProjectionClient } from "./gateway-projection";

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
	].join("\n");
}

const CALLABLES = {
	summary: "org.get_org_usage",
	cost: "org.get_cost_drilldown",
	ledger: "org.get_billing_ledger",
} as const;

interface UsageOptions {
	json: boolean;
	period?: string;
	tediId?: string;
	source?: string;
	model?: string;
	limit?: number;
}

function table(headers: string[], rows: string[][]): string {
	const widths = headers.map((header, i) =>
		Math.max(header.length, ...rows.map((row) => row[i]?.length ?? 0)),
	);
	return [headers, ...rows]
		.map((row) =>
			row
				.map((cell, i) => cell.padEnd(widths[i] ?? 0))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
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

interface DailyShare {
	day: string;
	aiPercent: number;
	toolRunPercent: number;
	toolPercent: number;
}

function renderDaily(value: DailyShare[]): string {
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
	if (!Array.isArray(result.value)) {
		throw new Error("The gateway returned an unexpected usage daily result");
	}
	const value = result.value as DailyShare[];
	return options.json ? JSON.stringify(value, null, 2) : renderDaily(value);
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
			verb !== "daily")
	) {
		throw new Error(
			"Usage: tedix usage [summary|cost|ledger|daily] (see tedix usage --help)",
		);
	}
	if (verb === "daily") return runDailyUsage(client, options);
	const { period, tediId, source, model, limit } = options;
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

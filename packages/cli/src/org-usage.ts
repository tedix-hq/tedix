import type {
	BillingLedgerOutput,
	CostDrilldownOutput,
	OrgUsageOutput,
} from "@tedix/api-contract/contracts/org-usage";
import { BillingDailyUsageSchema } from "@tedix/api-contract/schemas/billing";
import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { z } from "zod";
import {
	innerFailureMessage,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import type { GatewayProjectionClient } from "./gateway-projection";
import {
	renderAgentUsage,
	renderCost,
	renderDaily,
	renderLedger,
	renderSummary,
	summarizeAgentUsage,
} from "./org-usage-render";
import { runCodemodeUsage } from "./usage";

export { orgUsageHelp, summarizeAgentUsage } from "./org-usage-render";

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

const dailyUsageResultSchema = z.object({ data: BillingDailyUsageSchema });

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

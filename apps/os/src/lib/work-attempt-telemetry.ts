import { RouteReasonSchema } from "@tedix/api-contract/schemas/work-tool-choice";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { formatCount, formatPercent, formatUsd } from "@/lib/format";
import { runnerExecutorName } from "@/lib/runner-names";

export type WorkAttemptTelemetrySource = {
	metadata?: Record<string, unknown> | null;
	runnerMetrics?: Record<string, unknown> | null;
};

export type WorkAttemptUsageBreakdown = {
	input: number | null;
	cached: number | null;
	output: number | null;
	reasoning: number | null;
};

export type WorkAttemptTelemetrySummary = {
	runner: string | null;
	routingRule: string | null;
	routingReason: string | null;
	model: string | null;
	effort: string | null;
	modelLabel: string | null;
	usage: WorkAttemptUsageBreakdown | null;
	usageLabel: string | null;
	estimatedCostUsd: number | null;
	costValueLabel: string | null;
	costLabel: string | null;
	/** What the route picker expected this run to cost before it started. */
	expectedCostLabel: string | null;
	/** How far the run moved the plan's allowance, such as "Weekly: 40% to 42% used". */
	planAllowanceLabel: string | null;
	summaryLine: string | null;
};

function nonEmptyText(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function nonNegativeInt(value: unknown): number | null {
	return typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		Number.isInteger(value)
		? value
		: null;
}

function nonNegativeNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;
}

function planAllowanceLabel(value: unknown): string | null {
	if (!isRecord(value)) return null;
	const before = nonNegativeNumber(value.before);
	const after = nonNegativeNumber(value.after);
	if (before === null || after === null) return null;
	const window = nonEmptyText(value.window);
	return `${window ? `${window}: ` : ""}${formatPercent(before / 100)} to ${formatPercent(after / 100)} used`;
}

export function formatAttemptCostUsd(
	costUsd: number | null | undefined,
): string | null {
	if (costUsd == null || !Number.isFinite(costUsd) || costUsd < 0) return null;
	return formatUsd(costUsd);
}

export function formatAttemptUsageBreakdown(
	usage: WorkAttemptUsageBreakdown | null,
): string | null {
	if (!usage) return null;
	const parts: string[] = [];
	if (usage.input !== null) {
		parts.push(`${formatCount(usage.input)} input`);
	}
	if (usage.cached !== null && usage.cached > 0) {
		parts.push(`${formatCount(usage.cached)} cached`);
	}
	if (usage.output !== null) {
		parts.push(`${formatCount(usage.output)} output`);
	}
	if (usage.reasoning !== null && usage.reasoning > 0) {
		parts.push(`${formatCount(usage.reasoning)} reasoning`);
	}
	return parts.length > 0 ? `${parts.join(", ")} tokens` : null;
}

export function readWorkAttemptTelemetry(
	source?: WorkAttemptTelemetrySource | null,
): WorkAttemptTelemetrySummary {
	const metadata = isRecord(source?.metadata) ? source.metadata : {};
	const runnerMetrics = isRecord(source?.runnerMetrics)
		? source.runnerMetrics
		: isRecord(metadata.runnerMetrics)
			? metadata.runnerMetrics
			: {};
	const routing = isRecord(metadata.routing) ? metadata.routing : {};
	const executor = nonEmptyText(routing.executor);
	const provider =
		executor === "t3" ? nonEmptyText(routing.modelProvider) : null;
	const runner = executor ? runnerExecutorName(executor) : null;
	const exploration = isRecord(routing.exploration) ? routing.exploration : {};
	const usualRunner = nonEmptyText(exploration.topPick);
	const decider =
		routing.decider === "Clef" || routing.decider === "Jev"
			? routing.decider
			: null;
	const why = nonEmptyText(routing.reason)?.replace(/^(Clef|Jev):\s*/, "");
	const picked = executor
		? [
				runnerExecutorName(executor),
				nonEmptyText(routing.configuredModel) &&
					`on ${nonEmptyText(routing.configuredModel)}`,
				nonEmptyText(routing.effort) &&
					`at ${nonEmptyText(routing.effort)} effort`,
			]
				.filter(Boolean)
				.join(" ")
		: null;
	const routeReason = RouteReasonSchema.safeParse(routing.routeReason);
	const clef = isRecord(routing.clef) ? routing.clef : {};
	const routingReason = [
		usualRunner
			? `This run tested an alternative to the rule’s first choice, ${runnerExecutorName(usualRunner)}.`
			: null,
		decider && picked && why
			? `${decider} picked ${picked} because ${why.replace(/\.$/, "")}.`
			: why,
		routeReason.success && routeReason.data.probability !== null
			? `It rated this route ${Math.round(routeReason.data.probability * 100)}% likely to fit${
					routeReason.data.cutoff !== null
						? `; it needs at least ${Math.round(routeReason.data.cutoff * 100)}%`
						: ""
				}.`
			: null,
		routeReason.success && routeReason.data.refused.length > 0
			? `It left out ${routeReason.data.refused
					.map(({ route, why }) => `${route} (${why})`)
					.join("; ")}.`
			: null,
		typeof clef.afterAttemptId === "string"
			? "This was a retry, so Tedix chose the route again."
			: null,
	]
		.filter(Boolean)
		.join(" ");
	const runnerTelemetry = isRecord(metadata.runnerTelemetry)
		? metadata.runnerTelemetry
		: {};

	const model =
		nonEmptyText(runnerMetrics.modelId) ??
		nonEmptyText(runnerTelemetry.model) ??
		nonEmptyText(routing.model) ??
		nonEmptyText(routing.configuredModel);
	const effort =
		nonEmptyText(runnerMetrics.effort) ??
		nonEmptyText(runnerTelemetry.reasoningEffort) ??
		nonEmptyText(routing.effort);
	const modelLabel = model && effort ? `${model} (${effort} effort)` : model;

	const usageRecord = isRecord(metadata.usage)
		? metadata.usage
		: isRecord(runnerMetrics.usage)
			? runnerMetrics.usage
			: isRecord(runnerTelemetry.usage)
				? runnerTelemetry.usage
				: null;

	const input =
		nonNegativeInt(usageRecord?.input) ??
		nonNegativeInt(runnerMetrics.tokensIn);
	const cached = nonNegativeInt(usageRecord?.cached);
	const output =
		nonNegativeInt(usageRecord?.output) ??
		nonNegativeInt(runnerMetrics.tokensOut);
	const reasoning = nonNegativeInt(usageRecord?.reasoning);

	const usage =
		input !== null || cached !== null || output !== null || reasoning !== null
			? { input, cached, output, reasoning }
			: null;
	const usageLabel = formatAttemptUsageBreakdown(usage);

	const unknownBasis = runnerMetrics.costBasis === "unknown";
	const rawMetricsCost = nonNegativeNumber(runnerMetrics.estimatedCostUsd);
	const metricsCost =
		unknownBasis && rawMetricsCost === 0 ? null : rawMetricsCost;
	const estimatedCostUsd =
		metricsCost ??
		nonNegativeNumber(runnerTelemetry.estimatedCostUsd) ??
		nonNegativeNumber(metadata.estimatedCostUsd);
	const costValueLabel = formatAttemptCostUsd(estimatedCostUsd);
	const costLabel = costValueLabel ? `Est. ${costValueLabel}` : null;

	const summaryParts = [
		modelLabel ? `Model ${modelLabel}` : effort ? `${effort} effort` : null,
		usageLabel,
		costLabel,
	].filter((part): part is string => Boolean(part));

	return {
		runner: provider ? `${runner} (${runnerExecutorName(provider)})` : runner,
		routingRule: nonEmptyText(routing.rule),
		routingReason: routingReason || null,
		model,
		effort,
		modelLabel,
		usage,
		usageLabel,
		estimatedCostUsd,
		costValueLabel,
		costLabel,
		expectedCostLabel: formatAttemptCostUsd(
			nonNegativeNumber(metadata.expectedCostUsd),
		),
		planAllowanceLabel: planAllowanceLabel(
			metadata.runnerSubscription ?? runnerMetrics.subscription,
		),
		summaryLine: summaryParts.length > 0 ? summaryParts.join(" · ") : null,
	};
}

export type WorkRunCostTotal = {
	totalUsd: number;
	label: string;
	/** Runs that reported no cost. The total is a floor when this is above 0. */
	unreported: number;
	runs: number;
};

/**
 * What the Work page says every run on the item cost together, or null when no
 * run reported a cost. A run with no reported cost is counted, never added as
 * $0, so a partial total says it is partial.
 */
export function sumWorkRunCost(
	attempts: ReadonlyArray<WorkAttemptTelemetrySource>,
): WorkRunCostTotal | null {
	let totalUsd = 0;
	let reported = 0;
	for (const attempt of attempts) {
		const cost = readWorkAttemptTelemetry(attempt).estimatedCostUsd;
		if (cost === null) continue;
		totalUsd += cost;
		reported += 1;
	}
	if (reported === 0) return null;
	const label = formatAttemptCostUsd(totalUsd);
	if (!label) return null;
	return {
		totalUsd,
		label,
		unreported: attempts.length - reported,
		runs: attempts.length,
	};
}

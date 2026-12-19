import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName as providerName } from "@tedix/api-contract/utils/agent-harness-name";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import { creditsName, totals } from "./data";

export const cloudflareName = "Cloudflare";

export function usageChartData(
	usage: AgentUsage,
	hourly: boolean,
	showCost: boolean,
) {
	const summary = totals(usage.groups);
	const cloudflare = showCost ? usage.cloudflare : undefined;
	const incompleteCloudflareDays = new Set(cloudflare?.incompleteDays);
	const chartHourly =
		hourly && !cloudflare?.rows.length && incompleteCloudflareDays.size === 0;
	const bucketKey = (bucket: string) => bucket.slice(0, chartHourly ? 13 : 10);
	const creditCount = usage.credits.reduce((sum, row) => sum + row.credits, 0);
	const usdPerCredit = usage.creditFx
		? (CREDIT_VALUE_EUR_MICROS * usage.creditFx.microUsdPerEur) / 1e12
		: null;
	const creditCost =
		usdPerCredit === null || creditCount === 0
			? null
			: creditCount * usdPerCredit;
	const reportCost = (row: AgentUsage["groups"][number]) =>
		row.costUsd === null || usdPerCredit === null
			? row.costUsd
			: Math.max(0, row.costUsd - (row.creditBackedCostUsd ?? 0));
	const totalCost =
		summary.cost === null && creditCost === null
			? null
			: usage.groups.reduce(
					(sum, row) => sum + (reportCost(row) ?? 0),
					creditCost ?? 0,
				);
	const series = Array.from(
		new Set([
			...usage.groups.map((row) => providerName(row.harness)),
			...(showCost && creditCost !== null ? [creditsName] : []),
			...(cloudflare?.rows.length ? [cloudflareName] : []),
		]),
	).sort();
	const buckets = new Map<string, Map<string, number>>();
	const step = chartHourly ? 3_600_000 : 86_400_000;
	for (
		let ms = Math.floor(Date.parse(usage.from) / step) * step;
		ms < Date.parse(usage.to);
		ms += step
	) {
		buckets.set(bucketKey(new Date(ms).toISOString()), new Map());
	}
	for (const row of usage.groups) {
		const bucket = buckets.get(bucketKey(row.bucket));
		if (!bucket) continue;
		const provider = providerName(row.harness);
		const value = showCost
			? reportCost(row)
			: (row.input ?? 0) + (row.output ?? 0);
		if (value !== null)
			bucket.set(provider, (bucket.get(provider) ?? 0) + value);
	}
	if (showCost && usdPerCredit !== null) {
		for (const row of usage.credits) {
			const bucket = buckets.get(bucketKey(row.bucket));
			if (bucket)
				bucket.set(
					creditsName,
					(bucket.get(creditsName) ?? 0) + row.credits * usdPerCredit,
				);
		}
	}
	const dailyCloudflare = new Map<string, number>();
	for (const row of cloudflare?.rows ?? [])
		dailyCloudflare.set(
			row.day,
			(dailyCloudflare.get(row.day) ?? 0) + row.costMicros,
		);
	for (const [day, costMicros] of dailyCloudflare)
		buckets.get(day)?.set(cloudflareName, costMicros / 1_000_000);
	const shares = new Map<string, number>();
	const bars = Array.from(buckets, ([bucket, values]) => {
		let positive = 0;
		let negative = 0;
		for (const [provider, value] of values) {
			if (value < 0) negative += value;
			else {
				shares.set(provider, (shares.get(provider) ?? 0) + value);
				positive += value;
			}
		}
		return { bucket, values, positive, negative };
	});
	const max = Math.max(0, ...bars.map((bar) => bar.positive));
	const min = Math.min(0, ...bars.map((bar) => bar.negative));
	const range = max - min;
	const total = bars.reduce((sum, bar) => sum + bar.positive, 0);
	return {
		summary,
		creditCount,
		creditCost,
		totalCost,
		chart: {
			incompleteCloudflareDays,
			chartHourly,
			series,
			shares,
			bars,
			max,
			min,
			range,
			total,
		},
	};
}

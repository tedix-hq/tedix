import { Gauge } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { TediUsageOutput } from "@tedix/api-contract/contracts/tedi-usage";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { MetricGrid } from "@/components/kumo/metric-grid";
import {
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { TelemetryStat } from "@/components/tool-telemetry";
import {
	formatCount,
	formatPercent,
	formatUsd,
	useOsFormattingPreferences,
} from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { tediUsageQueryOptions } from "@/lib/query-options/billing";

export const EFFICIENCY_PERIODS = [
	{ id: "live", label: "Live" },
	{ id: "24h", label: "24h" },
	{ id: "7d", label: "7d" },
	{ id: "30d", label: "30d" },
] as const;

export type EfficiencyPeriod = (typeof EFFICIENCY_PERIODS)[number]["id"];

type Usage = TediUsageOutput;

/**
 * A cost with unpriced calls is a floor, never a total: show the known
 * subtotal with a "+" rather than a falsely precise or zero amount.
 */
export function costLabel(
	usd: number | null,
	cost: Pick<Usage["cost"], "knownSubtotalUsd" | "pricedRowCount">,
): string {
	if (usd !== null) return formatUsd(usd);
	if (cost.pricedRowCount === 0) return "—";
	return `${formatUsd(cost.knownSubtotalUsd)}+`;
}

export function EfficiencyCard({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const [period, setPeriod] = useState<EfficiencyPeriod>("7d");
	const query = useQuery({
		...tediUsageQueryOptions(tediId, period),
		staleTime: 60_000,
	});
	const refused = isAuthorizationError(query.error);

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Efficiency</SectionTitle>
					<SectionDescription>
						Tokens, cost per day, and suggestions for spending less.
					</SectionDescription>
				</SectionHeading>
				<SectionActions className="max-sm:w-full">
					<KumoTabs
						value={period}
						onValueChange={(value) => setPeriod(value as EfficiencyPeriod)}
						className="w-full sm:w-auto"
						aria-label="Efficiency period"
						size="sm"
						tabs={EFFICIENCY_PERIODS.map(({ id, label }) => ({
							value: id,
							label,
						}))}
					/>
				</SectionActions>
			</SectionHeader>

			{query.isPending && <ListSkeleton rows={2} />}

			{query.isError && (
				<LoadError
					title={
						refused
							? "You do not have access to this tedi's usage"
							: "Efficiency could not be loaded"
					}
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}

			{query.data && <EfficiencyBody usage={query.data} />}
		</PageSection>
	);
}

export function EfficiencyBody({ usage }: { usage: Usage }) {
	useOsFormattingPreferences();
	const { totals, cost, efficiency, history, recommendations } = usage;

	if (totals.callCount === 0) {
		return (
			<Empty appearance="quiet">
				<EmptyHeader>
					<EmptyMedia variant="icon">
						<Gauge size={20} />
					</EmptyMedia>
					<EmptyTitle>No usage in this period</EmptyTitle>
					<EmptyDescription>
						Model calls appear here within about 15 minutes of running.
					</EmptyDescription>
				</EmptyHeader>
			</Empty>
		);
	}

	return (
		<>
			<MetricGrid appearance="bounded" aria-label="Usage totals" columns={4}>
				<TelemetryStat
					label="cost"
					value={costLabel(cost.totalUsd, cost)}
					tone={cost.costCompleteness === "complete" ? "neutral" : "warn"}
				/>
				<TelemetryStat
					label="per day"
					value={costLabel(cost.dailyAvgUsd, {
						pricedRowCount: cost.pricedRowCount,
						knownSubtotalUsd: cost.knownSubtotalUsd / dayCount(usage.period),
					})}
				/>
				<TelemetryStat label="tokens" value={formatCount(totals.totalTokens)} />
				<TelemetryStat label="calls" value={formatCount(totals.callCount)} />
				<TelemetryStat
					label="cache hit rate"
					value={
						efficiency.cacheHitRate === null
							? "—"
							: formatPercent(efficiency.cacheHitRate, 0)
					}
				/>
				<TelemetryStat
					label="tool success"
					value={
						efficiency.toolCallSuccessRate === null
							? "—"
							: formatPercent(efficiency.toolCallSuccessRate, 0)
					}
				/>
			</MetricGrid>

			<div className="grid min-w-0 gap-1.5">
				<Text as="span" role="label" tone="secondary">
					Daily cost
				</Text>
				{history.daily.length === 0 ? (
					<Text className="m-0" role="label" tone="secondary">
						No daily cost recorded in this period.
					</Text>
				) : (
					<ul
						aria-label="Daily cost"
						className="m-0 grid list-none gap-0.5 p-0"
					>
						{history.daily.map((day) => (
							<li
								key={day.date}
								data-date={day.date}
								className="flex min-w-0 items-baseline justify-between gap-3 px-3 py-1"
							>
								<Text as="span" tone="strong">
									{day.date}
								</Text>
								<Text as="span" className="tabular-nums" tone="secondary">
									{costLabel(day.estimatedCostUsd, day)} ·{" "}
									{formatCount(day.totalTokens)} tokens
								</Text>
							</li>
						))}
					</ul>
				)}
			</div>

			<div className="grid min-w-0 gap-1.5">
				<Text as="span" role="label" tone="secondary">
					Recommendations
				</Text>
				{recommendations.length === 0 ? (
					<Text className="m-0" role="label" tone="secondary">
						No recommendations for this period.
					</Text>
				) : (
					<ul
						aria-label="Recommendations"
						className="m-0 grid list-disc gap-1 pl-8 pr-3"
					>
						{recommendations.map((text) => (
							<li key={text}>
								<Text as="span">{text}</Text>
							</li>
						))}
					</ul>
				)}
			</div>
		</>
	);
}

function dayCount(period: EfficiencyPeriod): number {
	return period === "7d" ? 7 : period === "30d" ? 30 : 1;
}

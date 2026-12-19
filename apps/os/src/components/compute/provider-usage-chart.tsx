import { ChartPalette } from "@/components/kumo/event-chart";
import { SettingsSection } from "@/components/kumo/page";
import { useTheme } from "@/hooks/use-theme";
import { formatPercent } from "@/lib/format";
import { formatUsageBucket, formatUsageValue } from "./usage-formatters";
import { cloudflareName, type usageChartData } from "./usage-series";

export function ProviderUsageChart({
	chart,
	mode,
}: {
	chart: ReturnType<typeof usageChartData>["chart"];
	mode: "Cost" | "Tokens";
}) {
	const {
		incompleteCloudflareDays,
		chartHourly,
		series,
		shares,
		bars,
		max,
		min,
		range,
		total,
	} = chart;
	const { theme } = useTheme();
	const showCost = mode === "Cost";
	const colors = new Map(
		series.map((name, index) => [
			name,
			ChartPalette.categorical(index, theme === "dark"),
		]),
	);
	const label = (bucket: string) => formatUsageBucket(bucket, chartHourly);
	return (
		<SettingsSection
			heading={showCost ? "Cost by provider" : "Tokens by provider"}
			description={`Each ${chartHourly ? "hour" : "day"} in this period, in UTC.`}
		>
			{range > 0 ? (
				<figure
					aria-label={`${mode} by provider and ${chartHourly ? "hour" : "day"} (UTC)`}
				>
					<div
						className="flex h-40 items-stretch gap-px border-b border-kumo-hairline pt-1 sm:gap-1"
						role="list"
					>
						{bars.map(({ bucket, values, positive, negative }) => {
							const details = [
								label(bucket),
								...(incompleteCloudflareDays.has(bucket)
									? ["Cloudflare billing pending"]
									: []),
								...Array.from(
									values,
									([name, value]) =>
										`${name} ${formatUsageValue(value, showCost)}`,
								),
							];
							return (
								<div
									key={bucket}
									role="listitem"
									className="relative min-w-0 flex-1"
									title={details.join(" · ")}
									aria-label={details.join(", ")}
								>
									<div
										className="absolute flex w-full flex-col-reverse overflow-hidden rounded-t-sm"
										style={{
											bottom: `${(-100 * min) / range}%`,
											height: `${(100 * positive) / range}%`,
										}}
									>
										{series.map((name) => {
											const value = values.get(name) ?? 0;
											return (
												value > 0 && (
													<div
														key={name}
														style={{
															backgroundColor: colors.get(name),
															height: `${(100 * value) / positive}%`,
														}}
													/>
												)
											);
										})}
									</div>
									{negative < 0 && (
										<div
											className="absolute w-full rounded-b-sm"
											style={{
												top: `${(100 * max) / range}%`,
												height: `${(-100 * negative) / range}%`,
												backgroundColor: colors.get(cloudflareName),
											}}
										/>
									)}
								</div>
							);
						})}
					</div>
					<figcaption className="flex justify-between pt-2 type-tedix-caption text-kumo-subtle">
						<span>{label(bars[0]!.bucket)}</span>
						<span>UTC</span>
						<span>{label(bars.at(-1)!.bucket)}</span>
					</figcaption>
				</figure>
			) : (
				<p className="border-y border-kumo-hairline py-5 type-tedix-body text-kumo-subtle">
					No {showCost ? "priced usage" : "measured tokens"} to chart in this
					period.
				</p>
			)}
			{total > 0 && (
				<section aria-label="Usage share by provider" className="grid gap-2">
					<div
						className="flex h-2 overflow-hidden rounded-full"
						aria-hidden="true"
					>
						{series.map((name) => (
							<div
								key={name}
								style={{
									backgroundColor: colors.get(name),
									width: `${(100 * (shares.get(name) ?? 0)) / total}%`,
								}}
							/>
						))}
					</div>
					<ul className="flex flex-wrap gap-x-4 gap-y-1 type-tedix-caption">
						{series
							.filter((name) => (shares.get(name) ?? 0) > 0)
							.map((name) => (
								<li key={name} className="flex items-center gap-1.5">
									<span
										aria-hidden="true"
										className="size-2 rounded-full"
										style={{ backgroundColor: colors.get(name) }}
									/>
									{name}{" "}
									<span className="text-kumo-subtle">
										{formatPercent((shares.get(name) ?? 0) / total)}
									</span>
								</li>
							))}
					</ul>
				</section>
			)}
		</SettingsSection>
	);
}

import * as echarts from "echarts";
import {
	Chart,
	ChartPalette,
	TimeseriesChart,
} from "@/components/kumo/event-chart";
import { useTheme } from "@/hooks/use-theme";
import { formatChartShare, USAGE_ACTIVITIES } from "@/lib/billing-credits";
import { formatPercentPoints, useOsFormattingPreferences } from "@/lib/format";
import { formatDateTime } from "@/lib/time";

type UsageDay = {
	day: string;
	aiPercent: number;
	toolRunPercent: number;
	toolPercent: number;
};

export function UsageChart({
	days,
	loading = false,
}: {
	days: readonly UsageDay[];
	loading?: boolean;
}) {
	useOsFormattingPreferences();
	const { theme } = useTheme();
	const isDarkMode = theme === "dark";
	const date = (timestamp: number) =>
		formatDateTime(timestamp, {
			month: "short",
			day: "numeric",
			timeZone: "UTC",
		});
	const data = USAGE_ACTIVITIES.map(({ name, dailyKey }, index) => ({
		name,
		color: ChartPalette.categorical(index, isDarkMode),
		data: days.map(
			(day) => [Date.parse(day.day), day[dailyKey]] as [number, number],
		),
	}));
	return (
		<TimeseriesChart
			echarts={echarts}
			type="bar"
			data={data}
			height={300}
			isDarkMode={isDarkMode}
			loading={loading}
			xAxisName="Day (UTC)"
			xAxisTickFormat={date}
			yAxisName="Share of monthly credits"
			yAxisTickFormat={(value) => formatPercentPoints(value)}
			tooltipValueFormat={formatChartShare}
			tooltipTimestampFormat={date}
			ariaDescription="Daily share of monthly credits used, by activity"
			enableLegendSelection
		/>
	);
}

export function UsageBreakdownChart({
	series,
}: {
	series: { name: string; value: number; color: string }[];
}) {
	useOsFormattingPreferences();
	const { theme } = useTheme();
	return (
		<Chart
			echarts={echarts}
			isDarkMode={theme === "dark"}
			height={208}
			options={{
				animation: false,
				aria: {
					enabled: true,
					description: "Monthly credit usage by activity",
				},
				tooltip: {
					trigger: "item",
					valueFormatter: (value) => formatChartShare(Number(value)),
				},
				series: [
					{
						type: "pie",
						radius: ["62%", "88%"],
						label: { show: false },
						data: series.map(({ name, value, color }) => ({
							name,
							value,
							itemStyle: { color },
						})),
					},
				],
			}}
		/>
	);
}

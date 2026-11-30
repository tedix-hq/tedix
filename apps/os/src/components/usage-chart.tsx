import * as echarts from "echarts";
import {
	Chart,
	ChartPalette,
	TimeseriesChart,
} from "@/components/kumo/event-chart";
import { useTheme } from "@/hooks/use-theme";
import { formatChartShare, USAGE_ACTIVITIES } from "@/lib/billing-credits";
import { osLocale } from "@/lib/format";

type UsageDay = {
	day: string;
	aiPercent: number;
	codeRunPercent: number;
	toolPercent: number;
};

export function UsageChart({
	days,
	loading = false,
}: {
	days: readonly UsageDay[];
	loading?: boolean;
}) {
	const { theme } = useTheme();
	const isDarkMode = theme === "dark";
	const date = new Intl.DateTimeFormat(osLocale(), {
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
			xAxisTickFormat={(timestamp) => date.format(timestamp)}
			yAxisName="Share of monthly credits"
			yAxisTickFormat={(value) => `${value}%`}
			tooltipValueFormat={formatChartShare}
			tooltipTimestampFormat={(timestamp) => date.format(timestamp)}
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

import * as echarts from "echarts";
import { useMemo } from "react";
import { ChartPalette, TimeseriesChart } from "@/components/kumo/event-chart";
import { useTheme } from "@/hooks/use-theme";
import { osLocale } from "@/lib/format";

type EventVolumeBucket = {
	bucket: string;
	successEvents: number;
	failedEvents: number;
};

/**
 * Intentionally loaded behind the analytics route boundary: ECharts is useful
 * for trend reading, but it must not become part of the initial OS shell.
 * The adjacent table remains the accessible exact-value view.
 */
export function EventVolumeChart({
	buckets,
	loading = false,
}: {
	buckets: readonly EventVolumeBucket[];
	loading?: boolean;
}) {
	const { theme } = useTheme();
	const isDarkMode = theme === "dark";
	const data = useMemo(() => {
		const series = (
			name: string,
			color: string,
			key: "successEvents" | "failedEvents",
		) => ({
			name,
			color,
			data: buckets.map(
				(bucket) =>
					[Date.parse(bucket.bucket), bucket[key]] as [number, number],
			),
		});
		return [
			series(
				"Success",
				ChartPalette.semantic("Success", isDarkMode),
				"successEvents",
			),
			series(
				"Failed",
				ChartPalette.semantic("Attention", isDarkMode),
				"failedEvents",
			),
		];
	}, [buckets, isDarkMode]);
	const date = new Intl.DateTimeFormat(osLocale(), {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});

	return (
		<TimeseriesChart
			echarts={echarts}
			type="line"
			gradient
			data={data}
			height={240}
			isDarkMode={isDarkMode}
			loading={loading}
			yAxisMinInterval={1}
			xAxisTickFormat={(timestamp) => date.format(timestamp)}
			tooltipTimestampFormat={(timestamp) => date.format(timestamp)}
			ariaDescription="Daily successful and failed event volume"
		/>
	);
}

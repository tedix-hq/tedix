import { CustomChart } from "echarts/charts";
import { GridComponent } from "echarts/components";
import { graphic, init, use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import { workWaveBars, type WorkWave } from "./work-wave-bars";

use([GridComponent, CustomChart, SVGRenderer]);

export function WaveChart({
	waves,
	now,
	label,
	formatDate,
	compactLabels = false,
}: {
	waves: readonly WorkWave[];
	now: number;
	label: string;
	formatDate: (timestamp: number) => string;
	compactLabels?: boolean;
}) {
	const node = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const container = node.current;
		if (!container) return;
		const chart = init(container, undefined, { renderer: "svg" });
		const bars = workWaveBars(waves, now);
		const draw = () => {
			const styles = getComputedStyle(document.documentElement);
			const color = (app: string, os: string, fallback: string) =>
				styles.getPropertyValue(app).trim() ||
				styles.getPropertyValue(os).trim() ||
				fallback;
			const fg = color("--tedix-fg", "--foreground", "CanvasText");
			const border = color("--tedix-border", "--border", "GrayText");
			const accent = color("--tedix-primary", "--primary", "AccentColor");
			const labelSpace = compactLabels
				? 70
				: Math.min(250, Math.round(chart.getWidth() * 0.42));
			chart.setOption({
				animation: false,
				grid: { left: labelSpace, right: 24, top: 8, bottom: 36 },
				xAxis: {
					type: "time",
					axisLabel: {
						color: fg,
						hideOverlap: true,
						formatter: formatDate,
					},
					splitLine: { lineStyle: { color: border } },
				},
				yAxis: {
					type: "category",
					inverse: true,
					axisLabel: {
						color: fg,
						...(compactLabels
							? {}
							: { width: labelSpace - 12, overflow: "truncate", interval: 0 }),
					},
					data: waves.map(({ title }) =>
						compactLabels
							? (title.match(/^wave\s+\d+[a-z0-9]*/i)?.[0] ?? title)
							: title,
					),
				},
				series: [
					{
						type: "custom",
						data: bars,
						encode: { x: [1, 2], y: 0 },
						renderItem: (
							params: { coordSys: unknown },
							api: {
								coord(value: number[]): number[];
								value(index: number): number;
							},
						) => {
							const start = api.coord([api.value(1), api.value(0)]);
							const end = api.coord([api.value(2), api.value(0)]);
							const shape = graphic.clipRectByRect(
								{
									x: start[0]!,
									y: start[1]! - 6,
									width: Math.max(2, end[0]! - start[0]!),
									height: 12,
								},
								params.coordSys as {
									x: number;
									y: number;
									width: number;
									height: number;
								},
							);
							return shape
								? { type: "rect", shape, style: { fill: accent } }
								: undefined;
						},
					},
				],
			});
		};
		draw();
		const resize = new ResizeObserver(() => {
			chart.resize();
			if (!compactLabels) draw();
		});
		resize.observe(container);
		const theme = new MutationObserver(draw);
		window.addEventListener("tedix/formatting", draw);
		theme.observe(document.documentElement, { attributes: true });
		return () => {
			resize.disconnect();
			theme.disconnect();
			window.removeEventListener("tedix/formatting", draw);
			chart.dispose();
		};
	}, [waves, now, formatDate, compactLabels]);
	return (
		<div
			ref={node}
			role="img"
			aria-label={label}
			style={{ height: Math.max(140, waves.length * 22 + 48) }}
		/>
	);
}

import { formatNumber, useOsFormattingPreferences } from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { useState } from "react";
import { Empty } from "@/components/kumo/empty";
import { Text } from "@/components/kumo/text";

const CHART_PALETTE = [
	"var(--primary)",
	"var(--tedix-status-info)",
	"var(--tedix-status-success)",
	"var(--tedix-status-warning)",
	"var(--tedix-status-danger)",
	"var(--muted-foreground)",
] as const;

export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Widest bar in chart units, so a few days across a wide card stay crisp. */
const MAX_BAR_WIDTH = 20;
const BAR_GAP = 3;

/** `2026-11-28` as a short day label (`Nov 28`); other categories pass through. */
export function formatCategoryLabel(raw: string, long = false): string {
	if (!ISO_DAY.test(raw)) return raw;
	const date = new Date(`${raw}T00:00:00Z`);
	if (Number.isNaN(date.getTime())) return raw;
	return formatDateTime(
		date,
		long
			? {
					weekday: "short",
					month: "short",
					day: "numeric",
					year: "numeric",
					timeZone: "UTC",
				}
			: { month: "short", day: "numeric", timeZone: "UTC" },
	);
}

function niceStep(raw: number): number {
	const magnitude = 10 ** Math.floor(Math.log10(raw));
	const normalized = raw / magnitude;
	const nice =
		normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
	return nice * magnitude;
}

/**
 * Y-axis ticks on round steps (1, 2, 5, 10, …). Whole-number series never get
 * fractional ticks: a max of 4 or less counts up by one.
 */
function axisTicks(min: number, max: number, integers: boolean): number[] {
	const low = min;
	const high = max === min ? min + 1 : max;
	if (integers && high - low <= 4) {
		const ticks: number[] = [];
		for (let v = Math.floor(low); v <= Math.ceil(high); v++) ticks.push(v);
		return ticks;
	}
	let step = niceStep((high - low) / 4);
	if (integers) step = Math.max(1, step);
	const decimals = Math.max(0, -Math.floor(Math.log10(step)));
	const start = Math.floor(low / step) * step;
	const end = Math.ceil(high / step) * step;
	const ticks: number[] = [];
	for (let v = start; v <= end + step / 2; v += step)
		ticks.push(Math.round(v * 10 ** decimals) / 10 ** decimals);
	return ticks;
}

function formatChartNumber(value: number): string {
	return formatNumber(value, {
		maximumFractionDigits: 2,
		notation: Math.abs(value) >= 10_000 ? "compact" : "standard",
	});
}

export function CatalogSvgChart({
	label,
	chartType = "line",
	height = 220,
	categories,
	series,
}: {
	label: string;
	chartType?: "line" | "bar" | "area" | "combo";
	height?: number;
	categories: readonly string[];
	series: ReadonlyArray<{
		name: string;
		type?: "line" | "bar" | "area";
		tone?: 1 | 2 | 3 | 4 | 5 | 6;
		values: readonly number[];
	}>;
}) {
	useOsFormattingPreferences();
	const [activeIndex, setActiveIndex] = useState<number | null>(null);
	const count = Math.max(
		categories.length,
		...series.map((s) => s.values.length),
		0,
	);
	if (count === 0 || series.length === 0) {
		return <Empty appearance="quiet" title="No chart data" />;
	}
	const nums = series.flatMap((s) =>
		s.values.filter((v) => Number.isFinite(v)),
	);
	const ticks = axisTicks(
		nums.length ? Math.min(0, ...nums) : 0,
		nums.length ? Math.max(0, ...nums) : 1,
		nums.every((v) => Number.isInteger(v)),
	);
	const yMin = ticks[0]!;
	const yMax = ticks.at(-1)!;
	const tickLabels = ticks.map(formatChartNumber);
	const W = 640;
	const H = Math.max(140, height);
	const pad = {
		top: 12,
		right: 12,
		bottom: 28,
		left: Math.max(28, 12 + 7 * Math.max(...tickLabels.map((t) => t.length))),
	};
	const plotW = W - pad.left - pad.right;
	const plotH = H - pad.top - pad.bottom;
	const yOf = (v: number) =>
		pad.top + plotH - ((v - yMin) / (yMax - yMin)) * plotH;
	const bandW = plotW / count;
	const colorOf = (s: (typeof series)[number], idx: number) =>
		CHART_PALETTE[((s.tone ?? idx + 1) - 1) % CHART_PALETTE.length]!;
	const barSeries = series.filter((s) => (s.type ?? chartType) === "bar");
	// Any bars put every point in the middle of its day's band.
	const banded = barSeries.length > 0;
	const xOf = (i: number) =>
		banded
			? pad.left + bandW * (i + 0.5)
			: count === 1
				? pad.left + plotW / 2
				: pad.left + (i / (count - 1)) * plotW;
	const barW = Math.max(
		2,
		Math.min(
			MAX_BAR_WIDTH,
			(bandW * 0.7 - (barSeries.length - 1) * BAR_GAP) / barSeries.length,
		),
	);
	const groupW = barSeries.length * barW + (barSeries.length - 1) * BAR_GAP;
	const zeroY = yOf(Math.max(yMin, Math.min(0, yMax)));
	const labelStep = Math.max(1, Math.ceil(count / 7));
	const activeX = activeIndex === null ? 0 : xOf(activeIndex);
	const activePct = (activeX / W) * 100;

	return (
		<div
			className="relative flex min-w-0 flex-col gap-2"
			role="region"
			aria-label={label}
			onMouseLeave={() => setActiveIndex(null)}
		>
			<svg viewBox={`0 0 ${W} ${H}`} className="block w-full overflow-visible">
				<g aria-hidden="true">
					{ticks.map((tick, step) => {
						const y = yOf(tick);
						return (
							<g key={tick}>
								<line
									x1={pad.left}
									x2={W - pad.right}
									y1={y}
									y2={y}
									stroke="var(--border)"
									strokeDasharray={tick === 0 ? undefined : "3 3"}
								/>
								<text
									x={pad.left - 8}
									y={y + 4}
									textAnchor="end"
									fill="var(--muted-foreground)"
									fontSize="11"
									className="tabular-nums"
								>
									{tickLabels[step]}
								</text>
							</g>
						);
					})}
					{Array.from({ length: count }, (_, i) =>
						i % labelStep === 0 && categories[i] ? (
							<text
								key={i}
								x={xOf(i)}
								y={H - 8}
								textAnchor={
									banded || count === 1
										? "middle"
										: i === 0
											? "start"
											: i === count - 1
												? "end"
												: "middle"
								}
								fill="var(--muted-foreground)"
								fontSize="11"
							>
								{formatCategoryLabel(categories[i]!)}
							</text>
						) : null,
					)}
				</g>

				{activeIndex !== null ? (
					banded ? (
						<rect
							aria-hidden="true"
							x={pad.left + bandW * activeIndex}
							y={pad.top}
							width={bandW}
							height={plotH}
							rx={4}
							fill="var(--muted-foreground)"
							opacity={0.08}
						/>
					) : (
						<line
							aria-hidden="true"
							x1={activeX}
							x2={activeX}
							y1={pad.top}
							y2={pad.top + plotH}
							stroke="var(--muted-foreground)"
							strokeOpacity={0.6}
							strokeDasharray="3 3"
						/>
					)
				) : null}

				<g aria-hidden="true">
					{series.map((s, idx) => {
						const kind = s.type ?? chartType;
						const color = colorOf(s, idx);
						if (kind === "bar") {
							const bIdx = barSeries.indexOf(s);
							const baseOpacity = barSeries.length < series.length ? 0.5 : 0.9;
							return (
								<g key={s.name}>
									{s.values.map((v, i) => {
										if (!Number.isFinite(v) || v === 0) return null;
										const vy = yOf(v);
										return (
											<rect
												key={i}
												x={xOf(i) - groupW / 2 + bIdx * (barW + BAR_GAP)}
												y={Math.min(vy, zeroY)}
												width={barW}
												height={Math.max(1.5, Math.abs(zeroY - vy))}
												rx={Math.min(3, barW / 3)}
												fill={color}
												opacity={
													activeIndex === null || activeIndex === i
														? baseOpacity
														: baseOpacity * 0.55
												}
											/>
										);
									})}
								</g>
							);
						}
						const pts = s.values
							.map((v, i) =>
								Number.isFinite(v) ? ([i, xOf(i), yOf(v)] as const) : null,
							)
							.filter(
								(p): p is readonly [number, number, number] => p !== null,
							);
						if (!pts.length) return null;
						const areaD =
							kind === "area" && pts.length > 1
								? [
										`M ${pts[0]![1]} ${zeroY}`,
										...pts.map(([, x, y]) => `L ${x} ${y}`),
										`L ${pts.at(-1)![1]} ${zeroY} Z`,
									].join(" ")
								: null;
						return (
							<g key={s.name}>
								{areaD ? <path d={areaD} fill={color} opacity={0.14} /> : null}
								{pts.length > 1 ? (
									<polyline
										fill="none"
										stroke={color}
										strokeWidth={2.25}
										strokeLinecap="round"
										strokeLinejoin="round"
										points={pts.map(([, x, y]) => `${x},${y}`).join(" ")}
									/>
								) : null}
								{pts.map(([i, x, y]) =>
									i === activeIndex ? (
										<circle
											key={i}
											cx={x}
											cy={y}
											r={4.5}
											fill={color}
											stroke="var(--card)"
											strokeWidth={2}
										/>
									) : count <= 24 || pts.length === 1 ? (
										<circle key={i} cx={x} cy={y} r={2.75} fill={color} />
									) : null,
								)}
							</g>
						);
					})}
				</g>

				<g>
					{Array.from({ length: count }, (_, i) => (
						<rect
							key={i}
							x={pad.left + bandW * i}
							y={pad.top}
							width={bandW}
							height={plotH}
							fill="transparent"
							tabIndex={0}
							role="graphics-symbol"
							aria-label={`${categories[i] ? formatCategoryLabel(categories[i]!, true) : i + 1}: ${series.map((s) => `${s.name} ${s.values[i] !== undefined ? formatChartNumber(s.values[i]!) : "–"}`).join(", ")}`}
							onMouseEnter={() => setActiveIndex(i)}
							onFocus={() => setActiveIndex(i)}
							onBlur={() => setActiveIndex(null)}
						/>
					))}
				</g>
			</svg>

			{activeIndex !== null ? (
				<div
					data-chart-tooltip
					className="pointer-events-none absolute top-1 z-10 grid min-w-36 gap-1 rounded-lg bg-kumo-control px-2.5 py-2 shadow-tedix-floating ring ring-kumo-line"
					style={{
						left: `${activePct}%`,
						transform:
							activePct > 60
								? "translateX(calc(-100% - 12px))"
								: "translateX(12px)",
					}}
				>
					{categories[activeIndex] ? (
						<Text as="span" role="caption" weight="semibold">
							{formatCategoryLabel(categories[activeIndex]!, true)}
						</Text>
					) : null}
					{series.map((s, idx) => (
						<span
							key={s.name}
							className="grid grid-cols-[auto_1fr_auto] items-center gap-2"
						>
							<span
								aria-hidden="true"
								className="inline-block size-2 rounded-xs"
								style={{ backgroundColor: colorOf(s, idx) }}
							/>
							<Text as="span" role="caption" tone="secondary">
								{s.name}
							</Text>
							<Text
								as="span"
								role="caption"
								weight="medium"
								className="tabular-nums"
							>
								{s.values[activeIndex] !== undefined
									? formatChartNumber(s.values[activeIndex]!)
									: "–"}
							</Text>
						</span>
					))}
				</div>
			) : null}

			{series.length > 1 ? (
				<div className="flex flex-wrap items-center gap-3">
					{series.map((s, idx) => (
						<span key={s.name} className="inline-flex items-center gap-1.5">
							<span
								className="inline-block size-2.5 rounded-xs"
								style={{ backgroundColor: colorOf(s, idx) }}
							/>
							<Text as="span" role="caption" tone="secondary">
								{s.name}
							</Text>
						</span>
					))}
				</div>
			) : null}
		</div>
	);
}

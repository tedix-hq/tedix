import type {
	BillingDailyUsage as DailyUsage,
	BillingUsageWindow,
} from "@tedix/api-contract/schemas/billing";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { BillingCard, BillingCardSkeleton } from "@/components/billing-card";
import { LoadError } from "@/components/kumo/alert";
import { ChartPalette } from "@/components/kumo/event-chart";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { useTheme } from "@/hooks/use-theme";
import { formatPercentPoints } from "@/lib/format";
import { orpcErrorCode } from "@/lib/orpc-error";
import { billingDailyUsageQueryOptions } from "@/lib/query-options/billing";
import { formatDateTime } from "@/lib/time";

type Day = DailyUsage[number];

const WINDOWS = [
	{ value: "month", label: "This month" },
	{ value: "30d", label: "30 days", ariaLabel: "Last 30 days" },
	{ value: "7d", label: "7 days", ariaLabel: "Last 7 days" },
] as const;

// Kumo categorical slots 0, 5 and 3 (blue, orange, purple): the dataviz
// validator passes this order in light and dark; slot 1 (yellow) is too light.
const SERIES = [
	{ key: "aiPercent", name: "AI", slot: 0 },
	{ key: "toolRunPercent", name: "Tool runs", slot: 5 },
	{ key: "toolPercent", name: "Tools", slot: 3 },
] as const;

const dayTotal = (day: Day) =>
	SERIES.reduce((sum, series) => sum + day[series.key], 0);

const dayLabel = (day: string) =>
	formatDateTime(`${day}T00:00:00Z`, {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});

const describe = (values: Day) =>
	SERIES.map(
		(series) => `${series.name} ${formatPercentPoints(values[series.key], 2)}`,
	).join(", ");

/**
 * Each UTC day's share of the monthly credit allowance, stacked by AI, tool
 * runs and tools, for this month or the last 7 or 30 days of this period.
 */
export function BillingDailyUsage() {
	const [usageWindow, setUsageWindow] = useState<BillingUsageWindow>("month");
	const usage = useQuery({
		...billingDailyUsageQueryOptions(usageWindow),
		staleTime: 60_000,
	});
	return (
		<BillingCard
			title="Daily credit use"
			description="Share of the monthly allowance used each day (UTC)."
			actions={
				<SegmentedControl
					ariaLabel="Usage window"
					compact
					value={usageWindow}
					onValueChange={setUsageWindow}
					options={WINDOWS}
				/>
			}
		>
			{usage.isPending ? (
				<BillingCardSkeleton label="Loading daily credit use" />
			) : usage.isError ? (
				// The API answers NOT_FOUND only when the organization has no credit
				// pool; anything else is a failed read worth retrying.
				orpcErrorCode(usage.error) === "NOT_FOUND" ? (
					<Text tone="secondary">
						No billing account yet. Daily credit use appears once your
						organization has a plan.
					</Text>
				) : (
					<LoadError
						title="Daily credit use could not be loaded"
						error={usage.error}
						onRetry={() => void usage.refetch()}
						retrying={usage.isFetching}
					/>
				)
			) : (
				<DailyUsageChart days={usage.data} />
			)}
		</BillingCard>
	);
}

function DailyUsageChart({ days }: { days: DailyUsage }) {
	const { theme } = useTheme();
	const [active, setActive] = useState<string | null>(null);
	const totals = days.map(dayTotal);
	const max = Math.max(0, ...totals);
	if (days.length === 0 || max === 0) {
		return (
			<Text tone="secondary">
				{days.length === 0
					? "This billing period has just started, so there are no days to show yet."
					: "No credits were used in this window."}
			</Text>
		);
	}
	const colors = SERIES.map((series) =>
		ChartPalette.categorical(series.slot, theme === "dark"),
	);
	const windowSum = (key: (typeof SERIES)[number]["key"]) =>
		days.reduce((sum, day) => sum + day[key], 0);
	const windowTotals: Day = {
		day: "",
		aiPercent: windowSum("aiPercent"),
		toolRunPercent: windowSum("toolRunPercent"),
		toolPercent: windowSum("toolPercent"),
	};
	const shown = days.find((day) => day.day === active);
	return (
		<div className="grid gap-3">
			<p className="type-tedix-body tabular-nums" aria-live="polite">
				<span className="font-medium">
					{shown ? dayLabel(shown.day) : "This window"}:{" "}
					{formatPercentPoints(dayTotal(shown ?? windowTotals), 2)} of the
					monthly allowance
				</span>
				<span className="text-kumo-subtle">
					{" "}
					· {describe(shown ?? windowTotals)}
				</span>
			</p>
			<figure aria-label="Daily share of the monthly credit allowance by AI, tool runs and tools (UTC)">
				<p className="pb-1 type-tedix-caption text-kumo-subtle tabular-nums">
					Peak day {formatPercentPoints(max, 2)}
				</p>
				<div
					className="flex h-40 items-stretch gap-[2px] border-b border-kumo-hairline sm:gap-1"
					role="list"
					onPointerLeave={() => setActive(null)}
				>
					{days.map((day, index) => {
						const total = totals[index]!;
						const label = `${dayLabel(day.day)}: ${formatPercentPoints(total, 2)} of allowance (${describe(day)})`;
						return (
							<div
								key={day.day}
								role="listitem"
								aria-label={label}
								title={label}
								className="relative min-w-0 flex-1 data-[active=true]:bg-kumo-recessed"
								data-active={active === day.day}
								onPointerEnter={() => setActive(day.day)}
							>
								<div
									className="absolute bottom-0 flex w-full flex-col-reverse gap-[2px] overflow-hidden rounded-t-[4px]"
									style={{ height: `${(100 * total) / max}%` }}
								>
									{SERIES.map(
										(series, slot) =>
											day[series.key] > 0 && (
												<div
													key={series.key}
													data-series={series.key}
													className="min-h-px"
													style={{
														backgroundColor: colors[slot],
														flexGrow: day[series.key],
														flexBasis: 0,
													}}
												/>
											),
									)}
								</div>
							</div>
						);
					})}
				</div>
				<figcaption className="flex justify-between pt-2 type-tedix-caption text-kumo-subtle">
					<span>{dayLabel(days[0]!.day)}</span>
					<span>{dayLabel(days.at(-1)!.day)}</span>
				</figcaption>
			</figure>
			<ul className="flex flex-wrap gap-x-4 gap-y-1 type-tedix-caption">
				{SERIES.map((series, slot) => (
					<li key={series.key} className="flex items-center gap-1.5">
						<span
							aria-hidden="true"
							className="size-2 rounded-full"
							style={{ backgroundColor: colors[slot] }}
						/>
						{series.name}
						<span className="text-kumo-subtle tabular-nums">
							{formatPercentPoints(windowTotals[series.key], 2)}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

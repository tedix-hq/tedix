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
import { formatCredits, formatPercentPoints } from "@/lib/format";
import { orpcErrorCode } from "@/lib/orpc-error";
import { billingDailyUsageQueryOptions } from "@/lib/query-options/billing";
import { formatDateTime } from "@/lib/time";

type Day = DailyUsage[number];

/** A trial is one period that can cross a month end, so it is not "this month". */
const windows = (trial: boolean) =>
	[
		{ value: "month", label: trial ? "This trial" : "This month" },
		{ value: "30d", label: "30 days", ariaLabel: "Last 30 days" },
		{ value: "7d", label: "7 days", ariaLabel: "Last 7 days" },
	] as const;

/** How the chosen range reads in a sentence. */
const rangeName = (usageWindow: BillingUsageWindow, trial: boolean) =>
	usageWindow === "month"
		? trial
			? "this trial"
			: "this month"
		: usageWindow === "30d"
			? "the last 30 days"
			: "the last 7 days";

// Kumo categorical slots 0, 5 and 3 (blue, orange, purple): the dataviz
// validator passes this order in light and dark; slot 1 (yellow) is too light.
const SERIES = [
	{ key: "ai", name: "AI", slot: 0 },
	{ key: "toolRun", name: "Code runs", slot: 5 },
	{ key: "tool", name: "Service actions", slot: 3 },
] as const;

/** Each kind's use, as shares of the monthly allowance or as credits. */
type Use = Record<(typeof SERIES)[number]["key"], number>;
type Unit = "Percent" | "Credits";

const amounts = (day: Day, unit: Unit): Use => ({
	ai: day[`ai${unit}`],
	toolRun: day[`toolRun${unit}`],
	tool: day[`tool${unit}`],
});

const total = (use: Use) => use.ai + use.toolRun + use.tool;

/**
 * Credits when the plan includes none, or when no day has a share: a share of
 * nothing would hide real use.
 */
const usageUnit = (noneIncluded: boolean, days?: DailyUsage): Unit =>
	noneIncluded || days?.every((day) => total(amounts(day, "Percent")) === 0)
		? "Credits"
		: "Percent";

const dayLabel = (day: string) =>
	formatDateTime(`${day}T00:00:00Z`, {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});

/**
 * Each UTC day's credit use, stacked by AI, code runs and service actions, for this month
 * or the last 7 or 30 days of this period. Shown as a share of the monthly
 * allowance, or as credits on a plan that includes none.
 */
export function BillingDailyUsage({
	noneIncluded = false,
	trial = false,
}: {
	/** The plan includes no credits, so there is no allowance to share out. */
	noneIncluded?: boolean;
	/** On a trial the shares are of the trial credits, not of a monthly allowance. */
	trial?: boolean;
}) {
	const [usageWindow, setUsageWindow] = useState<BillingUsageWindow>("month");
	const usage = useQuery({
		...billingDailyUsageQueryOptions(usageWindow),
		staleTime: 60_000,
	});
	const unit = usageUnit(noneIncluded, usage.data);
	const allowance = trial ? "your trial credits" : "the monthly allowance";
	return (
		<BillingCard
			title="Daily credit use"
			description={
				unit === "Credits"
					? "Credits used each day (UTC)."
					: `Share of ${allowance} used each day (UTC).`
			}
			actions={
				<SegmentedControl
					ariaLabel="Time range"
					compact
					value={usageWindow}
					onValueChange={setUsageWindow}
					options={windows(trial)}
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
				<DailyUsageChart
					days={usage.data}
					unit={unit}
					allowance={allowance}
					range={rangeName(usageWindow, trial)}
				/>
			)}
		</BillingCard>
	);
}

function DailyUsageChart({
	days,
	unit,
	allowance,
	range,
}: {
	days: DailyUsage;
	unit: Unit;
	/** What a share is of, as it reads mid-sentence, such as "the monthly allowance". */
	allowance: string;
	/** The chosen range as it reads mid-sentence, such as "the last 7 days". */
	range: string;
}) {
	const { theme } = useTheme();
	const [active, setActive] = useState<string | null>(null);
	const uses = days.map((day) => amounts(day, unit));
	const max = Math.max(0, ...uses.map(total));
	if (days.length === 0 || max === 0) {
		return (
			<Text tone="secondary">
				{days.length === 0
					? "This billing period has just started, so there are no days to show yet."
					: `No credits were used in ${range}.`}
			</Text>
		);
	}
	const colors = SERIES.map((series) =>
		ChartPalette.categorical(series.slot, theme === "dark"),
	);
	const format = (value: number) =>
		unit === "Credits" ? formatCredits(value) : formatPercentPoints(value, 2);
	const describe = (use: Use) =>
		SERIES.map((series) => `${series.name} ${format(use[series.key])}`).join(
			", ",
		);
	const windowSum = (key: keyof Use) =>
		uses.reduce((sum, use) => sum + use[key], 0);
	const windowUse: Use = {
		ai: windowSum("ai"),
		toolRun: windowSum("toolRun"),
		tool: windowSum("tool"),
	};
	const activeIndex = days.findIndex((day) => day.day === active);
	const shown = uses[activeIndex] ?? windowUse;
	return (
		<div className="grid gap-3">
			<p className="type-tedix-body tabular-nums" aria-live="polite">
				<span className="font-medium">
					{activeIndex < 0
						? `${range.charAt(0).toUpperCase()}${range.slice(1)}`
						: dayLabel(days[activeIndex]!.day)}
					: {format(total(shown))}
					{unit === "Percent" && ` of ${allowance}`}
				</span>
				<span className="text-kumo-subtle"> · {describe(shown)}</span>
			</p>
			{unit === "Percent" && total(windowUse) > 100 && (
				<p className="type-tedix-caption text-kumo-subtle">
					This can pass 100% because it also counts credits used before a limit
					reset, from credit packs or with pay-as-you-go.
				</p>
			)}
			<figure
				aria-label={`${unit === "Credits" ? "Credits used each day" : `Daily share of ${allowance}`} by AI, code runs and service actions (UTC)`}
			>
				<p className="pb-1 type-tedix-caption text-kumo-subtle tabular-nums">
					Peak day {format(max)}
				</p>
				<div
					className="flex h-40 items-stretch gap-[2px] border-b border-kumo-hairline sm:gap-1"
					role="list"
					onPointerLeave={() => setActive(null)}
				>
					{days.map((day, index) => {
						const use = uses[index]!;
						const label = `${dayLabel(day.day)}: ${format(total(use))}${unit === "Percent" ? ` of ${allowance}` : ""} (${describe(use)})`;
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
									style={{ height: `${(100 * total(use)) / max}%` }}
								>
									{SERIES.map(
										(series, slot) =>
											use[series.key] > 0 && (
												<div
													key={series.key}
													data-series={series.key}
													className="min-h-px"
													style={{
														backgroundColor: colors[slot],
														flexGrow: use[series.key],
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
							{format(windowUse[series.key])}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

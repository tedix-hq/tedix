import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Meter } from "@/components/kumo/meter";
import { Text } from "@/components/kumo/text";
import { plainToolTitle } from "@/lib/approval-titles";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, formatDurationMs, relativeTime } from "@/lib/time";
import {
	type TediToolEvent,
	type ToolBreakdownRow,
	toolLabel,
} from "@/lib/tool-events";
import { cn } from "@/lib/utils";

/** Scale to the busiest tool, keeping low-volume tools visible. */
function barPercent(calls: number, maxCalls: number): number {
	if (maxCalls <= 0) return 0;
	return Math.max(4, Math.round((calls / maxCalls) * 100));
}

/**
 * One tool's rollup. The meter compares call volume against the busiest
 * tool in the window; failures tint it warning.
 */
export function ToolBreakdownRowView({
	row,
	maxCalls,
	selected = false,
	onSelect,
}: {
	row: ToolBreakdownRow;
	maxCalls: number;
	selected?: boolean;
	onSelect?: () => void;
}) {
	useOsFormattingPreferences();
	const latency = formatDurationMs(row.medianLatencyMs);
	return (
		<li>
			<Button
				aria-pressed={selected}
				onClick={onSelect}
				data-tool={row.toolName}
				className={cn(
					"grid w-full gap-1 px-3 py-2 text-left",
					selected && "bg-kumo-tint",
				)}
				multiline
				variant="ghost"
			>
				<span className="flex min-w-0 items-baseline justify-between gap-3">
					<Text as="span" className="truncate" tone="strong" weight="medium">
						{plainToolTitle(row.toolName)}
					</Text>
					<Text
						as="span"
						className="shrink-0 tabular-nums"
						role="label"
						tone="secondary"
					>
						{formatCount(row.calls)} {row.calls === 1 ? "call" : "calls"}
						{row.failures > 0 ? ` · ${formatCount(row.failures)} failed` : ""}
						{latency ? ` · usually ${latency}` : ""}
					</Text>
				</span>
				<Meter
					aria-hidden
					label={`${plainToolTitle(row.toolName)} call volume`}
					hideLabel
					value={barPercent(row.calls, maxCalls)}
					trackClassName="h-1.5"
					indicatorClassName={
						row.failures > 0
							? "from-kumo-warning via-kumo-warning to-kumo-warning"
							: "from-kumo-info via-kumo-info to-kumo-info"
					}
				/>
			</Button>
		</li>
	);
}

export function ToolEventRow({ event }: { event: TediToolEvent }) {
	useOsFormattingPreferences();
	const latency = formatDurationMs(event.latencyMs);
	return (
		<li
			data-slot="evidence-row"
			data-success={event.success === null ? "unknown" : String(event.success)}
			className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 rounded-lg px-3 py-2"
		>
			<div
				data-slot="evidence-row-signal"
				aria-hidden
				className={cn(
					"mt-1.5 size-2 shrink-0 rounded-full bg-kumo-interact",
					event.success === true && "bg-kumo-success",
					event.success === false && "bg-kumo-danger",
				)}
			/>
			<div
				data-slot="evidence-row-content"
				className="min-w-0 truncate font-medium text-kumo-strong type-tedix-body"
			>
				{plainToolTitle(toolLabel(event.toolName))}
			</div>
			<div data-slot="evidence-row-status" className="min-w-0">
				<Badge
					variant={
						event.success === false
							? "error"
							: event.success === true
								? "success"
								: "outline"
					}
				>
					{event.success === false
						? "Failed"
						: event.success === true
							? "Succeeded"
							: "Result not recorded"}
				</Badge>
			</div>
			{event.error ? (
				<div
					data-slot="evidence-row-detail"
					className="col-span-2 col-start-2 min-w-0 text-kumo-danger type-tedix-caption"
				>
					{event.error}
				</div>
			) : null}
			<div
				data-slot="evidence-row-detail"
				className="col-span-2 col-start-2 min-w-0 text-kumo-subtle type-tedix-caption tabular-nums"
			>
				<time dateTime={event.createdAt} title={absoluteTime(event.createdAt)}>
					{relativeTime(event.createdAt)}
				</time>
				{latency ? ` · ${latency}` : ""}
			</div>
		</li>
	);
}

import type {
	SkillWorkflowRunTimeline,
	SkillWorkflowTimelineEvent,
} from "@tedix/api-contract/schemas/skill-run-schemas";
import { PauseIcon, PlayIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { useReplay } from "@/components/run-timeline-replay";
import { RunTimelineStep } from "@/components/run-timeline-step";
import {
	barHue,
	barStyle,
	laneHue,
	outcomeLabel,
} from "@/components/run-timeline-style";
import { readableField, stepTitle } from "@/lib/run-step-content";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
	SheetDescription,
} from "@/components/kumo/sheet";
import { Slider } from "@/components/kumo/slider";
import { Text } from "@/components/kumo/text";
import { isTimelineWait, layoutRunTimeline } from "@/lib/run-timeline";
import { formatDurationMs } from "@/lib/time";

export function RunTimelineChart({
	timeline,
}: {
	timeline: SkillWorkflowRunTimeline;
}) {
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [search, setSearch] = useState("");
	const selected = timeline.events.find((event) => event.id === selectedId);
	const layout = layoutRunTimeline(timeline, Date.now());
	const calls = timeline.events.filter(
		(event) => event.kind === "mcp" || event.kind === "network",
	);
	const elapsed =
		timeline.run.startedAt &&
		(timeline.run.completedAt ||
			["running", "paused"].includes(timeline.run.status))
			? (timeline.run.completedAt
					? Date.parse(timeline.run.completedAt)
					: Date.now()) - Date.parse(timeline.run.startedAt)
			: null;
	const select = (event: SkillWorkflowTimelineEvent) => setSelectedId(event.id);
	const replay = useReplay();
	const playhead = replay.progress;
	return (
		<div className="grid min-w-0 gap-4" data-run-timeline>
			<Label className="grid gap-2">
				Find a step
				<Input
					aria-label="Find a step"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
					placeholder="Search tasks or tools"
				/>
			</Label>
			{search.trim() && (
				<Surface
					aria-label="Matching steps"
					className="flex max-h-56 min-w-0 flex-wrap gap-2 overflow-y-auto p-2"
				>
					{timeline.events
						.filter((event) =>
							`${event.name} ${event.method ?? ""} ${event.lane}`
								.toLowerCase()
								.includes(search.toLowerCase().trim()),
						)
						.map((event) => (
							<Button
								key={event.id}
								variant="outline"
								className="max-w-full shrink-0"
								onClick={() => select(event)}
								multiline
							>
								{readableField(event.name)} ·{" "}
								{formatDurationMs(event.durationMs) ?? "Time not recorded"}
							</Button>
						))}
				</Surface>
			)}
			<MetricGrid columns={5} appearance="bounded" aria-label="Run summary">
				<MetricItem
					label="Elapsed"
					value={formatDurationMs(elapsed) ?? "Not recorded"}
				/>
				<MetricItem
					label="Calls succeeded"
					value={calls.filter((event) => event.outcome === "success").length}
				/>
				<MetricItem
					label="Calls failed"
					value={calls.filter((event) => event.outcome === "failure").length}
				/>
				<MetricItem
					label="Calls pending"
					value={calls.filter((event) => event.outcome === "pending").length}
				/>
				<MetricItem
					label="Recorded waits"
					value={timeline.events.filter(isTimelineWait).length}
				/>
			</MetricGrid>
			{timeline.coverage === "partial" && (
				<Alert variant="warning">
					<AlertDescription>
						Partial history — some calls or timings were not recorded. Gaps do
						not prove the run was idle.
					</AlertDescription>
				</Alert>
			)}
			{timeline.warnings.length > 0 && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Recording details ({timeline.warnings.length})
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<ul className="list-disc pl-5 wrap-anywhere">
							{timeline.warnings.map((warning, index) => (
								<li key={`${index}:${warning}`}>{warning}</li>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			<div className="flex flex-wrap gap-4" aria-label="Timeline legend">
				{(
					[
						["Finished", barStyle("success", laneHue(0), false)],
						["Failed", barStyle("failure", laneHue(0), false)],
						["Still running", barStyle("pending", laneHue(0), false)],
						["Recorded wait", barStyle("success", laneHue(0), true)],
					] as const
				).map(([label, style]) => (
					<Text
						key={label}
						as="span"
						role="label"
						className="flex items-center gap-1.5"
					>
						<span aria-hidden className="h-3 w-5 rounded" style={style} />
						{label}
					</Text>
				))}
				<Text as="span" tone="secondary" className="type-tedix-caption">
					Each row has its own color.
				</Text>
			</div>
			{layout.start !== null && layout.span > 0 && (
				<div
					className="flex flex-wrap items-center gap-3 sm:ml-44"
					aria-label="Replay"
				>
					<Button
						variant="outline"
						size="sm"
						onClick={replay.toggle}
						aria-label={replay.playing ? "Pause replay" : "Replay the run"}
					>
						{replay.playing ? (
							<PauseIcon aria-hidden />
						) : (
							<PlayIcon aria-hidden />
						)}
						{replay.playing ? "Pause" : playhead === null ? "Replay" : "Resume"}
					</Button>
					<Slider
						ariaLabel="Replay position"
						className="min-w-40 flex-1"
						min={0}
						max={100}
						step={0.1}
						value={playhead ?? 100}
						onValueChange={(value) => replay.seek(value)}
					/>
					<Text as="span" tone="secondary" className="type-tedix-caption">
						{formatDurationMs(((playhead ?? 100) / 100) * layout.span) ?? "0s"}{" "}
						of {formatDurationMs(layout.span)}
					</Text>
					{playhead !== null && (
						<Button variant="ghost" size="sm" onClick={replay.reset}>
							Show all
						</Button>
					)}
				</div>
			)}
			{layout.start !== null && (
				<div
					className="flex justify-between gap-2 text-kumo-subtle type-tedix-caption sm:ml-44"
					aria-label="Time scale"
				>
					<span>0s</span>
					<span>{formatDurationMs(layout.span / 2)}</span>
					<span>{formatDurationMs(layout.span)}</span>
				</div>
			)}
			{layout.lanes.map((lane, laneIndex) => (
				<div
					key={lane.id}
					className="grid min-w-0 gap-2 border-b border-kumo-line pb-3 sm:grid-cols-[10rem_minmax(0,1fr)]"
					data-timeline-lane={lane.id}
				>
					<Text
						as="h3"
						role="label"
						weight="medium"
						className="m-0 wrap-anywhere"
					>
						{lane.label}
					</Text>
					<div
						className="relative min-w-0 rounded bg-kumo-tint"
						style={{ height: lane.tracks * 48 }}
					>
						{[0, 25, 50, 75, 100].map((tick) => (
							<span
								key={tick}
								aria-hidden
								className="pointer-events-none absolute inset-y-0 border-l border-kumo-line"
								style={{ left: `${tick}%` }}
							/>
						))}
						{lane.entries.map(({ event, left, width, track }) => {
							// During a replay a step appears when it starts and grows until it ends.
							if (playhead !== null && left > playhead) return null;
							const shown =
								playhead === null ? width : Math.min(width, playhead - left);
							return (
								<Button
									key={event.id}
									variant="ghost"
									size="sm"
									multiline
									aria-label={`${event.name} · ${outcomeLabel(event.outcome)} · ${formatDurationMs(event.durationMs) ?? "duration unknown"}`}
									title={`${event.name} · ${outcomeLabel(event.outcome)}`}
									onClick={() => select(event)}
									data-timeline-event={event.id}
									data-outcome={event.outcome}
									data-wait={isTimelineWait(event) || undefined}
									className="absolute !h-11 !min-w-2 !justify-start !p-0"
									style={{
										left: `min(${left}%, calc(100% - 8px))`,
										width: `${shown}%`,
										maxWidth: `max(8px, ${100 - left}%)`,
										top: track * 48,
									}}
								>
									<span
										aria-hidden
										data-hue={barHue(event.outcome, laneHue(laneIndex))}
										className="h-5 w-full overflow-hidden rounded"
										style={barStyle(
											event.outcome,
											laneHue(laneIndex),
											isTimelineWait(event),
										)}
									/>
								</Button>
							);
						})}
						{playhead !== null && (
							<span
								aria-hidden
								data-replay-playhead
								className="pointer-events-none absolute inset-y-0 border-l-2 border-kumo-contrast"
								style={{ left: `${playhead}%` }}
							/>
						)}
					</div>
				</div>
			))}
			{timeline.events.length === 0 && (
				<Text as="p" tone="secondary">
					No events were recorded for this run.
				</Text>
			)}
			{layout.untimed.length > 0 && (
				<div className="grid gap-2">
					<Text as="h3" role="label" weight="medium">
						Timing unknown ({layout.untimed.length})
					</Text>
					<div className="flex flex-wrap gap-2">
						{layout.untimed.map((event) => (
							<Button
								key={event.id}
								variant="outline"
								onClick={() => select(event)}
								className="max-w-full"
								multiline
							>
								{event.name} · {outcomeLabel(event.outcome)}
							</Button>
						))}
					</div>
				</div>
			)}
			<Sheet
				open={Boolean(selected)}
				onOpenChange={(open) => {
					if (!open) setSelectedId(null);
				}}
			>
				<SheetContent size="lg">
					<SheetHeader className="pr-16">
						<SheetTitle>
							{selected ? stepTitle(selected) : "Step details"}
						</SheetTitle>
						<SheetDescription>
							{selected
								? "Read what this step was asked to do and what it returned."
								: "Select a step"}
						</SheetDescription>
					</SheetHeader>
					{selected && (
						<RunTimelineStep
							key={`${selected.id}:${selected.status}`}
							runId={timeline.run.id}
							event={selected}
						/>
					)}
				</SheetContent>
			</Sheet>
		</div>
	);
}

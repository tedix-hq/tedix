import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import {
	formatCredits,
	formatUsd,
	osTimeZone,
	useOsFormattingPreferences,
} from "@/lib/format";
import {
	calendarRepeatPhrase,
	repeatPhrase,
} from "@tedix/api-contract/utils/chat-schedule-time";
import { scheduleInWords, scheduleText } from "@/lib/skill-schedule-words";
import { repeatText } from "@tedix/api-contract/utils/task-repeat";
import {
	formatClockTime,
	formatScheduleTimestamp,
	formatWallClockTime,
} from "@/lib/time";
import { plainWorkText, workDate } from "@/lib/work-detail";
import type {
	ScheduledJob,
	ScheduledJobChange,
} from "@/lib/scheduled-job-actions";
import { RunScheduledSkillButton } from "./run-scheduled-skill-button";
import { ScheduledJobMenuItems } from "./scheduled-job-menu-items";
import { ScheduleStopDate } from "./schedule-stop-date";
import { ChatScheduleDetails } from "./chat-schedule-details";
import { coverLastDay } from "./schedule-cover";

export const scheduleKinds = {
	tedi: "Tedi",
	skill: "Skill",
	app: "App",
	chat: "Workspace chat",
	event: "Event trigger",
	task: "Repeating task",
};

export const scheduleStatuses = {
	scheduled: "Active",
	paused: "Paused",
	finished: "Finished",
} as const;

export function scheduleStatus(
	row: OsScheduleRow,
): keyof typeof scheduleStatuses {
	if (
		row.kind === "tedi" &&
		row.expiresAt &&
		Date.parse(row.expiresAt) <= Date.now()
	)
		return "finished";
	if (row.pausedTediName && row.enabled) return "paused";
	if (row.enabled) return "scheduled";
	return row.kind === "event" && row.checkInWakeAt ? "finished" : "paused";
}

const resultLabels: Record<
	NonNullable<OsScheduleRow["lastResult"]>["status"],
	string
> = {
	queued: "Queued",
	running: "Running",
	paused: "Paused",
	completed: "Completed",
	failed: "Failed",
	canceled: "Canceled",
	skipped: "Skipped",
	denied: "Denied",
	awaiting_approval: "Awaiting approval",
	budget_blocked: "Held by spending limit",
	delivered: "Event delivered",
	reminder_posted: "Reminder posted",
};

function eventDriven(row: OsScheduleRow) {
	return row.kind === "event" || (row.kind === "app" && row.cron === null);
}

function ScheduleTime({ at, timeZone }: { at: string; timeZone?: string }) {
	return <time dateTime={at}>{formatScheduleTimestamp(at, timeZone)}</time>;
}

function LastResult({ row }: { row: OsScheduleRow }) {
	const result =
		row.lastResult ??
		(row.kind === "event" && row.checkInWakeAt
			? {
					status: "delivered" as const,
					at: row.checkInWakeAt,
					skillRunId: undefined,
					reason: undefined,
				}
			: null);
	if (!result)
		return row.lastResult === undefined ? "No result available" : "Not run yet";
	const label = resultLabels[result.status];
	return (
		<>
			{result.skillRunId ? (
				<Link href={`/work/runs/${result.skillRunId}`}>{label}</Link>
			) : (
				label
			)}
			{result.reason && (
				<Text as="p" tone="secondary">
					{result.reason}
				</Text>
			)}
			{result.at ? (
				<Text as="p" tone="secondary">
					<ScheduleTime at={result.at} />
				</Text>
			) : null}
		</>
	);
}

function RecentRunCosts({
	usage,
}: {
	usage: NonNullable<OsScheduleRow["usage"]>;
}) {
	if (usage.recentRuns.length === 0) return null;
	return (
		<div className="mt-2">
			<Text as="p" weight="medium">
				Recent run costs
			</Text>
			<ul>
				{usage.recentRuns.map(({ at, cost }, index) => (
					<li key={index}>
						<Text as="span" tone="secondary">
							{at ? <ScheduleTime at={at} /> : "Run date unknown"}
							{" · "}
							{cost === null
								? "Not known yet"
								: "credits" in cost
									? formatCredits(cost.credits)
									: `${formatUsd(cost.providerUsd)} in provider costs`}
						</Text>
					</li>
				))}
			</ul>
		</div>
	);
}

function taskRepeatText(row: Extract<OsScheduleRow, { kind: "task" }>) {
	return repeatText(
		row.cron
			? { cron: row.cron, timeZone: "UTC" }
			: { afterDoneDays: row.afterDoneDays ?? 1, timeZone: "UTC" },
	);
}

function runsText(row: OsScheduleRow, viewerZone: string) {
	if (row.kind === "task") return taskRepeatText(row);
	if (eventDriven(row)) return "When an event arrives";
	if (row.kind === "chat" && row.calendarRepeat)
		return calendarRepeatPhrase(row.calendarRepeat, formatWallClockTime);
	if (!row.cron?.trim()) {
		if (row.kind !== "chat" && row.kind !== "tedi") return "—";
		const next = row.nextRunAt ? Date.parse(row.nextRunAt) : null;
		const timeZone =
			row.kind === "chat" ? (row.timeZone ?? viewerZone) : viewerZone;
		return (
			repeatPhrase(row.repeatMinutes, next, timeZone, formatClockTime) ?? "Once"
		);
	}
	if (row.kind === "tedi" && row.timeZone) {
		// The expression already holds the local time of its own zone.
		const { text, zone } = scheduleInWords(row.cron, "UTC");
		if (!text) return "Custom schedule";
		const place = row.timeZone === viewerZone || zone === "none";
		return place ? text : `${text} (${row.timeZone})`;
	}
	return scheduleText(
		row.cron,
		row.nextRunAt,
		viewerZone,
		row.kind === "skill" ? row.runsAt : undefined,
	);
}

function rowKey(row: OsScheduleRow) {
	if (row.kind === "app") return `${row.kind}:${row.gadgetId}:${row.id}`;
	if (row.kind === "tedi") return `${row.kind}:${row.tediId}:${row.id}`;
	if (row.kind === "chat") return `${row.kind}:${row.workspaceId}:${row.id}`;
	if (row.kind === "event") return `${row.kind}:${row.tediId}:${row.id}`;
	return `${row.kind}:${row.id}`;
}

export function SchedulesTable({
	items,
	changing,
	onToggle,
	onChangeJob,
	onEditJob,
	onRequestDelete,
	onHandOff,
}: {
	items: OsScheduleRow[];
	changing: boolean;
	onToggle: (row: OsScheduleRow) => void;
	onChangeJob: (change: ScheduledJobChange) => void;
	onEditJob: (row: ScheduledJob) => void;
	onRequestDelete: (row: OsScheduleRow) => void;
	onHandOff: (row: OsScheduleRow) => void;
}) {
	useOsFormattingPreferences();
	const timeZone =
		osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	return (
		<Table scrollLabel="Schedules" mobileLayout="stacked">
			<TableHeader>
				<TableRow>
					<TableHead>Schedule</TableHead>
					<TableHead>Runs</TableHead>
					<TableHead>Last result</TableHead>
					<TableHead>Next run</TableHead>
					<TableHead>Status</TableHead>
					<TableHead>Actions</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{items.map((row) => (
					<TableRow key={rowKey(row)}>
						<TableCell>
							<div className="min-w-0">
								<Text
									as="p"
									className="max-w-prose break-words"
									weight="medium"
								>
									{row.kind === "skill" || row.kind === "task" ? (
										<Link
											variant="record"
											href={
												row.kind === "skill"
													? `/skills/${row.id}`
													: `/work/items/${row.id}`
											}
										>
											{plainWorkText(row.name)}
										</Link>
									) : (
										row.name
									)}
								</Text>
								<Text as="p" tone="secondary">
									{[
										scheduleKinds[row.kind],
										row.source === scheduleKinds[row.kind] ? null : row.source,
										row.kind === "event" ? row.filter : null,
										row.kind === "chat" ? row.timeZone : null,
									]
										.filter(Boolean)
										.join(" · ")}
								</Text>
								{row.kind === "skill" &&
									row.cover &&
									Date.parse(row.cover.until) > Date.now() && (
										<Text as="p" tone="secondary" className="whitespace-normal">
											{row.cover.name} is told about failures through{" "}
											{coverLastDay(row.cover.until, timeZone)}
										</Text>
									)}
								{row.kind === "chat" && (
									<ChatScheduleDetails
										details={row.chatDetails}
										href={`/workspace/${row.workspaceId}?${new URLSearchParams({
											conversation: row.conversationId,
											pane: "chat",
										})}`}
									/>
								)}
								{row.usage && (row.kind !== "task" || row.tediId) && (
									<Text as="p" tone="secondary">
										Runs for {row.usage.runsFor ?? "an unnamed person"}
									</Text>
								)}
								{row.kind === "chat" && scheduleStatus(row) === "paused" && (
									<Text as="p" tone="secondary" className="whitespace-normal">
										No automatic runs while paused. A run already in progress
										can still finish.
									</Text>
								)}
								{row.kind === "tedi" && row.expiresAt ? (
									<ScheduleStopDate
										at={row.expiresAt}
										timeZone={row.timeZone ?? "UTC"}
									/>
								) : null}
							</div>
						</TableCell>
						<TableCell label="Runs" className="whitespace-normal">
							{runsText(row, timeZone)}
						</TableCell>
						<TableCell label="Last result">
							{row.kind === "task" && !row.tediId ? (
								"—"
							) : (
								<LastResult row={row} />
							)}
							{row.usage && <RecentRunCosts usage={row.usage} />}
						</TableCell>
						<TableCell label="Next run">
							{scheduleStatus(row) !== "scheduled" ? (
								"—"
							) : row.kind === "task" ? (
								row.nextRunAt ? (
									<time dateTime={row.nextRunAt}>
										{row.tediId ? "" : "Due "}
										{workDate(row.nextRunAt)}
									</time>
								) : (
									"No due date"
								)
							) : row.nextRunAt ? (
								<ScheduleTime
									at={row.nextRunAt}
									timeZone={row.kind === "chat" ? row.timeZone : undefined}
								/>
							) : eventDriven(row) ? (
								"On the next event"
							) : row.kind === "tedi" && row.expiresAt ? (
								"—"
							) : (
								"Unavailable"
							)}
						</TableCell>
						<TableCell label="Status">
							{row.kind === "task" && row.handoffFirstDue
								? `Handoff confirmed · first new task ${workDate(row.handoffFirstDue)}`
								: scheduleStatus(row) === "paused" &&
									  row.enabled &&
									  row.pausedTediName
									? `Paused with ${row.pausedTediName}`
									: scheduleStatuses[scheduleStatus(row)]}
						</TableCell>
						<TableCell>
							{row.canManage ? (
								<div className="flex items-center gap-2">
									{row.kind === "skill" ? (
										<RunScheduledSkillButton
											skillId={row.id}
											disabled={changing}
										/>
									) : null}
									<RowActionsMenu label={`Actions for ${row.name}`}>
										{row.kind === "skill" ? (
											<>
												<DropdownMenuLinkItem
													href={`/skills/${row.id}/settings#skill-schedules-title`}
												>
													Change days or time
												</DropdownMenuLinkItem>
												<DropdownMenuLinkItem
													href={`/skills/${row.id}/settings#skill-schedules-title`}
												>
													Who covers failures
												</DropdownMenuLinkItem>
												<DropdownMenuLinkItem href={`/skills/${row.id}/runs`}>
													See past runs
												</DropdownMenuLinkItem>
											</>
										) : null}
										{row.kind === "task" && !row.tediId && row.nextRunAt && (
											<DropdownMenuItem
												disabled={changing}
												onClick={() => onHandOff(row)}
											>
												{row.handoffFirstDue
													? "View handoff"
													: "Carry into a new period"}
											</DropdownMenuItem>
										)}
										{row.kind === "tedi" || row.kind === "chat" ? (
											scheduleStatus(row) !== "finished" && (
												<ScheduledJobMenuItems
													row={row}
													changing={changing}
													onChange={onChangeJob}
													onEdit={onEditJob}
												/>
											)
										) : row.kind === "task" && !row.tediId ? null : (
											<DropdownMenuItem
												disabled={changing}
												onClick={() => onToggle(row)}
											>
												{row.enabled ? "Pause" : "Resume"}
											</DropdownMenuItem>
										)}
										{row.kind === "app" ||
										(row.kind === "task" && row.handoffFirstDue) ? null : (
											<DropdownMenuItem
												disabled={changing}
												onClick={() => onRequestDelete(row)}
											>
												{row.kind === "task" ? "Stop repeating" : "Delete"}
											</DropdownMenuItem>
										)}
									</RowActionsMenu>
								</div>
							) : (
								"—"
							)}
						</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

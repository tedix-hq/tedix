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
import { osTimeZone, useOsFormattingPreferences } from "@/lib/format";
import { scheduleText } from "@/lib/skill-schedule-words";
import { formatDateTime } from "@/lib/time";
import { RunScheduledSkillButton } from "./run-scheduled-skill-button";

export const scheduleKinds = {
	tedi: "Tedi",
	skill: "Skill",
	app: "App",
	chat: "Workspace chat",
	event: "Event trigger",
};

export const scheduleStatuses = {
	scheduled: "Active",
	paused: "Paused",
	finished: "Finished",
} as const;

export function scheduleStatus(
	row: OsScheduleRow,
): keyof typeof scheduleStatuses {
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

function ScheduleTime({ at }: { at: string }) {
	return (
		<time dateTime={at}>
			{formatDateTime(new Date(at), {
				dateStyle: "medium",
				timeStyle: "short",
			})}
		</time>
	);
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
	onRequestDelete,
}: {
	items: OsScheduleRow[];
	changing: boolean;
	onToggle: (row: OsScheduleRow) => void;
	onRequestDelete: (row: OsScheduleRow) => void;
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
									{row.kind === "skill" ? (
										<Link variant="record" href={`/skills/${row.id}`}>
											{row.name}
										</Link>
									) : (
										row.name
									)}
								</Text>
								<Text as="p" tone="secondary">
									{[
										scheduleKinds[row.kind],
										row.kind === "skill" ? null : row.source,
										row.kind === "event" ? row.filter : null,
									]
										.filter(Boolean)
										.join(" · ")}
								</Text>
							</div>
						</TableCell>
						<TableCell label="Runs" className="whitespace-normal">
							{eventDriven(row)
								? "When an event arrives"
								: row.cron?.trim()
									? scheduleText(
											row.cron,
											row.nextRunAt,
											timeZone,
											row.kind === "skill" ? row.runsAt : undefined,
										)
									: "—"}
						</TableCell>
						<TableCell label="Last result">
							<LastResult row={row} />
						</TableCell>
						<TableCell label="Next run">
							{!row.enabled || row.pausedTediName ? (
								"—"
							) : row.nextRunAt ? (
								<ScheduleTime at={row.nextRunAt} />
							) : eventDriven(row) ? (
								"On the next event"
							) : (
								"Unavailable"
							)}
						</TableCell>
						<TableCell label="Status">
							{row.enabled && row.pausedTediName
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
												<DropdownMenuLinkItem href={`/skills/${row.id}/runs`}>
													See past runs
												</DropdownMenuLinkItem>
											</>
										) : null}
										{row.kind === "tedi" || row.kind === "chat" ? null : (
											<DropdownMenuItem
												disabled={changing}
												onClick={() => onToggle(row)}
											>
												{row.enabled ? "Pause" : "Resume"}
											</DropdownMenuItem>
										)}
										{row.kind === "app" ? null : (
											<DropdownMenuItem
												disabled={changing}
												onClick={() => onRequestDelete(row)}
											>
												Delete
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

import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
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

export const scheduleKinds = {
	tedi: "Tedi",
	skill: "Skill",
	app: "App",
	chat: "Workspace chat",
	event: "Event trigger",
};

export const scheduleStatuses = {
	scheduled: "Scheduled",
	paused: "Paused",
	finished: "Finished",
} as const;

export function scheduleStatus(
	row: OsScheduleRow,
): keyof typeof scheduleStatuses {
	if (row.enabled) return "scheduled";
	return row.kind === "event" && row.checkInWakeAt ? "finished" : "paused";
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
		<div className="overflow-x-auto">
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Schedule</TableHead>
						<TableHead>Type</TableHead>
						<TableHead>Runs</TableHead>
						<TableHead>Next run</TableHead>
						<TableHead>Status</TableHead>
						<TableHead>Actions</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((row) => (
						<TableRow key={rowKey(row)}>
							<TableCell>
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
								{row.kind !== "skill" ? (
									<Text as="p" tone="secondary">
										{row.kind === "event"
											? `${row.source} · ${row.filter}`
											: row.source}
									</Text>
								) : null}
								{row.kind === "event" && row.checkInWakeAt ? (
									<Text as="p" tone="secondary">
										History · Check-in wake ·{" "}
										{formatDateTime(new Date(row.checkInWakeAt), {
											dateStyle: "medium",
											timeStyle: "short",
										})}
									</Text>
								) : null}
							</TableCell>
							<TableCell>{scheduleKinds[row.kind]}</TableCell>
							<TableCell>
								{row.kind === "event"
									? "When it happens"
									: row.cron?.trim()
										? scheduleText(
												row.cron,
												row.nextRunAt,
												timeZone,
												row.kind === "skill" ? row.runsAt : undefined,
											)
										: "—"}
							</TableCell>
							<TableCell>
								{row.nextRunAt
									? formatDateTime(new Date(row.nextRunAt), {
											dateStyle: "medium",
											timeStyle: "short",
										})
									: "—"}
							</TableCell>
							<TableCell>{scheduleStatuses[scheduleStatus(row)]}</TableCell>
							<TableCell>
								{row.canManage ? (
									<div className="flex flex-wrap gap-2">
										{row.kind === "tedi" || row.kind === "chat" ? null : (
											<Button
												variant="secondary"
												disabled={changing}
												onClick={() => onToggle(row)}
											>
												{row.enabled ? "Pause" : "Resume"}
											</Button>
										)}
										{row.kind === "app" ? null : (
											<Button
												variant="secondary"
												disabled={changing}
												onClick={() => onRequestDelete(row)}
											>
												Delete
											</Button>
										)}
									</div>
								) : (
									"—"
								)}
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
		</div>
	);
}

import { Clock } from "@phosphor-icons/react";
import type { OsWorkspaceSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { useTediModelLine } from "./tedi-model-line";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import {
	lastRunFailure,
	lastRunLine,
	nextRunLine,
	scheduleWhen,
} from "@/lib/workspace-schedules";
import { WorkspaceSchedulePersonalRead } from "./workspace-schedule-personal-read";
import {
	PauseScheduleButton,
	UnlinkSkillButton,
} from "./workspace-schedule-row-actions";

/** "Run by Research Tedi · Automation": who runs the skill and how. */
function runsByLine(schedule: OsWorkspaceSchedule): string {
	return [
		schedule.tediName ? `Run by ${schedule.tediName}` : "No tedi runs it yet",
		schedule.hasWorkflow ? "Automation" : "Instructions",
	].join(" · ");
}

export function WorkspaceScheduleRow({
	schedule,
	workspaceId,
}: {
	schedule: OsWorkspaceSchedule;
	workspaceId: string;
}) {
	useOsFormattingPreferences();
	const canManage = useCanManageTedis();
	const next = schedule.enabled ? nextRunLine(schedule.nextRunAt) : null;
	const failure =
		schedule.lastRun?.status === "failed"
			? lastRunFailure(schedule.lastRun, schedule)
			: null;
	const modelLine = useTediModelLine(schedule.tediId);
	const titleId = `workspace-schedule-${schedule.resourceId}`;
	return (
		<Surface
			render={<article />}
			tier="panel"
			aria-labelledby={titleId}
			className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-3 p-4 sm:flex sm:p-6"
			data-workspace-schedule={schedule.skillId}
		>
			<Clock
				aria-hidden
				size={20}
				className="mt-0.5 shrink-0 text-kumo-subtle"
			/>
			<div className="grid min-w-0 flex-1 gap-2">
				<Text
					as="h3"
					id={titleId}
					role="section"
					tone="strong"
					weight="semibold"
					className="m-0 wrap-anywhere"
				>
					{schedule.name}
				</Text>
				{schedule.purpose && (
					<Text as="p" role="body" tone="secondary" className="m-0">
						{schedule.purpose}
					</Text>
				)}
				<Text as="p" role="body" className="m-0" data-schedule-when>
					{scheduleWhen(schedule)}
				</Text>
				<Text
					as="p"
					role="label"
					tone="secondary"
					className="m-0"
					data-schedule-runs-by
				>
					{runsByLine(schedule)}
					{modelLine && !schedule.hasWorkflow ? ` · ${modelLine}` : null}
				</Text>
				<Text
					as="p"
					role="label"
					tone={failure ? "error" : "secondary"}
					className="m-0"
					data-schedule-last-run
				>
					{failure
						? `Last run failed: ${failure.reason}`
						: lastRunLine(schedule.lastRun)}
				</Text>
				{failure?.details && (
					<Collapsible
						className="text-kumo-subtle type-tedix-control"
						data-schedule-last-run-details
					>
						<CollapsibleDefaultTrigger className="group/disclosure">
							Technical details
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<p className="m-0 whitespace-pre-wrap wrap-anywhere">
								{failure.details}
							</p>
						</CollapsibleDefaultContent>
					</Collapsible>
				)}
				{next && (
					<Text
						as="p"
						role="label"
						tone="secondary"
						className="m-0"
						data-schedule-next-run
					>
						{next}
					</Text>
				)}
				{schedule.personalRead?.canAllow && (
					<WorkspaceSchedulePersonalRead
						access={schedule.personalRead}
						resourceId={schedule.resourceId}
						workspaceId={workspaceId}
					/>
				)}
			</div>
			<div className="col-start-2 flex shrink-0 flex-wrap items-center gap-3 sm:flex-col sm:items-end">
				<Link
					className="w-fit"
					variant="navigation"
					href={`/skills/${encodeURIComponent(schedule.skillId)}/runs`}
				>
					See runs
				</Link>
				{canManage && schedule.cron !== null && (
					<PauseScheduleButton
						skillId={schedule.skillId}
						name={schedule.name}
						paused={!schedule.enabled}
						workspaceId={workspaceId}
					/>
				)}
				<UnlinkSkillButton
					skillId={schedule.skillId}
					name={schedule.name}
					workspaceId={workspaceId}
				/>
			</div>
		</Surface>
	);
}

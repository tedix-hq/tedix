import { useCanManageTedis } from "@/lib/tedi-permissions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer, useState } from "react";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import type { SkillReportDelivery } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { plainRunErrorReason } from "@tedix/api-contract/utils/run-error";
import { DeleteScheduleDialog } from "@/components/delete-schedule-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	SettingsSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SectionDescription,
} from "@/components/kumo/page";
import { ListEmpty, ListState } from "@/components/list-state";
import { ScheduleCover } from "@/components/schedule-cover";
import {
	AddSkillScheduleDialog,
	skillScheduleBlocker,
} from "@/components/skill-schedule-add-dialog";
import {
	SkillScheduleDialog,
	scheduleUpdateConfirmation,
	type SkillScheduleUpdateResult,
	useUpdateSkillSchedule,
} from "@/components/skill-schedule-controls";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { skillSpecificSchedulesQueryOptions } from "@/lib/query-options/skills";
import { errorMessage } from "@/lib/orpc-error";
import { osTimeZone, useOsFormattingPreferences } from "@/lib/format";
import { inputLabel } from "@/lib/skill-anatomy-labels";
import { scheduleText } from "@/lib/skill-schedule-words";
import { formatScheduleTimestamp, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useTediNames } from "@/lib/use-tedi-names";

/** "Period: last_7_days" for each value a scheduled run starts with. */
function startValues(params: SkillSchedule["params"]): string[] {
	return Object.entries(params ?? {}).map(
		([name, value]) =>
			`${inputLabel(name)}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
	);
}

/**
 * Show the saved recurrence and the next run in the viewer's time zone.
 */
export function SkillSchedulePage({ skill }: { skill: SkillEntry }) {
	useOsFormattingPreferences();
	const queryClient = useQueryClient();
	const schedules = useQuery(skillSpecificSchedulesQueryOptions(skill.id));
	const canManage = useCanManageTedis();
	const role = useOsOperationalContext().data?.authority.role;
	const canDelete = role === "owner" || role === "admin";
	const blocker = canDelete
		? skillScheduleBlocker(skill)
		: "Ask an owner or admin to add a schedule.";
	const [adding, setAdding] = useState(false);
	const [skillForm, resetSkillForm] = useState(0);
	const tediNames = useTediNames();
	const [, tick] = useReducer((value: number) => value + 1, 0);
	const [editing, setEditing] = useState<
		(SkillSchedule & { reportDelivery?: SkillReportDelivery }) | null
	>(null);
	const [deleting, setDeleting] = useState<{
		skillId: string;
		name: string;
	} | null>(null);
	const [notice, setNotice] = useState<SkillScheduleUpdateResult | null>(null);
	const now = Date.now();
	const timezone =
		osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const update = useUpdateSkillSchedule(setNotice);
	const remove = useMutation({
		mutationFn: (skillId: string) =>
			osApi.skills.removeSchedule({ id: skillId }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() }),
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.tedis.listSchedules.key(),
				}),
			]);
			setNotice(null);
			setDeleting(null);
		},
	});
	useEffect(() => {
		const next = Math.min(
			...(schedules.data?.schedules ?? [])
				.flatMap((schedule) => [
					schedule.enabled && !schedule.pausedTediName
						? Date.parse(schedule.nextFireAt)
						: Number.NaN,
					// A cover ends by itself, so redraw when it does.
					Date.parse(schedule.failureRecipients?.cover?.until ?? ""),
				])
				.filter((time) => Number.isFinite(time) && time > now),
		);
		if (!Number.isFinite(next)) return;
		const timer = setTimeout(tick, Math.min(next - now, 2_147_483_647));
		return () => clearTimeout(timer);
	}, [schedules.data, now]);
	return (
		<SettingsSection
			aria-labelledby="skill-schedules-title"
			className="[overflow-wrap:anywhere]"
		>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="skill-schedules-title">Schedule</SectionTitle>
					<SectionDescription>
						Times are shown in your time zone ({timezone}).
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<ListState
				query={schedules}
				label="schedules"
				isEmpty={schedules.data?.schedules.length === 0}
				empty={
					<ListEmpty
						title="No schedule"
						description={`This skill runs only when someone starts it.${blocker && role ? ` ${blocker}` : ""}`}
						action={
							blocker ? undefined : (
								<Button
									onClick={() => {
										resetSkillForm((current) => current + 1);
										setAdding(true);
									}}
								>
									Add schedule
								</Button>
							)
						}
					/>
				}
			>
				<Collection>
					{(schedules.data?.schedules ?? []).map((schedule) => {
						const starts = startValues(schedule.params);
						const pausedTediName = schedule.enabled
							? schedule.pausedTediName
							: null;
						const nextFireAt = Date.parse(schedule.nextFireAt);
						const hasNext = Number.isFinite(nextFireAt) && nextFireAt > now;
						return (
							<li
								key={schedule.id}
								data-schedule-row
								className="grid min-w-0 gap-1.5 px-4 py-3"
							>
								<span className="flex flex-wrap items-center gap-2">
									<Text as="strong" role="body" data-schedule-cadence>
										{scheduleText(
											schedule.cron,
											schedule.nextFireAt,
											timezone,
											schedule.runsAt,
										)}
									</Text>
									<Badge
										variant={
											pausedTediName
												? "warning"
												: schedule.enabled
													? "success"
													: "outline"
										}
									>
										{pausedTediName
											? `Paused with ${pausedTediName}`
											: schedule.enabled
												? "On"
												: "Off"}
									</Badge>
								</span>
								<Text as="span" role="label" tone="secondary">
									{pausedTediName ? (
										<Link href="/team" variant="prose">
											Resume it in Team
										</Link>
									) : !schedule.enabled ? (
										"No runs planned"
									) : hasNext ? (
										`Next run ${relativeTime(schedule.nextFireAt, new Date(now))} · ${formatScheduleTimestamp(schedule.nextFireAt)}`
									) : (
										"Next run unavailable"
									)}
									{schedule.lastFireAt
										? ` · last ran ${relativeTime(schedule.lastFireAt)}`
										: ""}
								</Text>
								<Text as="span" role="label" tone="secondary">
									Runs as{" "}
									{schedule.pausedTediName ??
										tediNames[schedule.tediId] ??
										"a tedi"}
									{starts.length > 0
										? ` · starts with ${starts.join(", ")}`
										: ""}
								</Text>
								{schedule.lastError ? (
									<Text as="span" role="label" tone="warning">
										Last error:{" "}
										{plainRunErrorReason(schedule.lastError) ??
											"The run did not say why it failed."}
									</Text>
								) : null}
								{schedule.lastBudgetBlockedAt ? (
									<Text as="span" role="label" tone="warning">
										Held back by the spending limit{" "}
										{relativeTime(schedule.lastBudgetBlockedAt)}
										{schedule.lastBudgetBlockedReason
											? ` · ${schedule.lastBudgetBlockedReason}`
											: ""}
									</Text>
								) : null}
								{schedule.failureRecipients ? (
									<ScheduleCover
										skillId={schedule.skillId}
										recipients={schedule.failureRecipients}
										timeZone={timezone}
										now={now}
										canManage={canDelete}
									/>
								) : null}
								<span className="flex flex-wrap items-center gap-2">
									{canManage ? (
										<>
											<Button
												size="sm"
												variant="outline"
												disabled={update.isPending}
												onClick={() =>
													update.mutate({
														id: schedule.skillId,
														enabled: !schedule.enabled,
													})
												}
											>
												{schedule.enabled ? "Turn off" : "Turn on"}
											</Button>
											<Button
												size="sm"
												variant="outline"
												disabled={update.isPending}
												onClick={() => setEditing(schedule)}
											>
												Change days or time
											</Button>
										</>
									) : (
										<Text as="span" role="label" tone="secondary">
											To change this schedule, ask an organization owner or
											admin.
										</Text>
									)}
									{canDelete ? (
										<Button
											size="sm"
											variant="outline"
											disabled={update.isPending || remove.isPending}
											onClick={() => {
												remove.reset();
												setDeleting({
													skillId: schedule.skillId,
													name: skill.title,
												});
											}}
										>
											Delete schedule
										</Button>
									) : null}
									{schedule.lastRunId ? (
										<Link
											href={`/work/runs/${schedule.lastRunId}`}
											variant="navigation"
											title={
												schedule.lastFireAt
													? formatScheduleTimestamp(schedule.lastFireAt)
													: undefined
											}
										>
											Open latest run
										</Link>
									) : null}
								</span>
								{notice?.skillId === schedule.skillId ? (
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="m-0"
										aria-live="polite"
									>
										{scheduleUpdateConfirmation(
											notice,
											timezone,
											schedule.pausedTediName,
										)}
									</Text>
								) : null}
								<Collapsible>
									<CollapsibleDefaultTrigger>
										Technical details
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent keepMounted>
										<ul className="m-0 grid min-w-0 list-none gap-0.5 px-2 pt-1 pb-2">
											{[
												...(schedule.runsAt
													? []
													: [`Stored schedule (UTC): ${schedule.cron}`]),
												...(schedule.lastError
													? [`Recorded error: ${schedule.lastError}`]
													: []),
												...(schedule.lastBudgetAdmissionClass
													? [
															`Spending class: ${schedule.lastBudgetAdmissionClass.replace(/_/g, " ")}`,
														]
													: []),
												...(starts.length > 0
													? [`Start values: ${JSON.stringify(schedule.params)}`]
													: []),
												`Schedule id: ${schedule.id}`,
											].map((line) => (
												<li key={line}>
													<Text
														role="label"
														tone="mono-secondary"
														className="m-0 wrap-anywhere"
													>
														{line}
													</Text>
												</li>
											))}
										</ul>
									</CollapsibleDefaultContent>
								</Collapsible>
							</li>
						);
					})}
				</Collection>
			</ListState>
			{update.isError ? (
				<p className="m-0 px-4 text-kumo-danger type-tedix-body" role="alert">
					{errorMessage(update.error, "The schedule could not be saved.")}
				</p>
			) : null}
			<DeleteScheduleDialog
				schedule={deleting}
				changing={remove.isPending}
				error={
					remove.isError
						? errorMessage(remove.error, "The schedule could not be deleted.")
						: null
				}
				onClose={() => setDeleting(null)}
				onDelete={({ skillId }) => remove.mutate(skillId)}
			/>
			<AddSkillScheduleDialog
				key={skillForm}
				open={adding && canDelete}
				skill={skill}
				close={() => setAdding(false)}
			/>
			{editing ? (
				<SkillScheduleDialog
					schedule={editing}
					timeZone={timezone}
					pausedTediName={
						schedules.data?.schedules.find((row) => row.id === editing.id)
							?.pausedTediName
					}
					canEditDelivery={canDelete}
					close={() => setEditing(null)}
				/>
			) : null}
		</SettingsSection>
	);
}

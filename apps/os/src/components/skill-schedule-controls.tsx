import { daysPhrase } from "@tedix/api-contract/utils/task-repeat";
import {
	type SkillReportDelivery,
	WorkspaceSkillRunsAtSchema,
	type WorkspaceSkillRunsAt,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
/**
 * Console controls for a manifest-owned skill schedule: turn it off and on,
 * and change when it fires. Both write through `skills.updateSchedule`,
 * which records one skill revision per change — the manifest and the
 * scheduler row cannot drift apart.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import {
	SkillReportDeliveryFields,
	useReportRecipients,
} from "@/components/skill-report-delivery-fields";
import { osApi } from "@/lib/api";
import { osLocale } from "@/lib/format";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import {
	localScheduleText,
	localSlotsFromCron,
	SCHEDULE_DAYS,
	scheduleInWords,
	scheduleText,
} from "@/lib/skill-schedule-words";
import { formatDateTime, formatScheduleTimestamp } from "@/lib/time";

export type SkillScheduleUpdateResult = {
	runsAt?: WorkspaceSkillRunsAt;
	skillId: string;
	cron: string;
	scheduleEnabled: boolean;
	changed: boolean;
	nextFireAt: string | null;
};

/** `skills.updateSchedule` with schedule/skill reads invalidated on settle. */
export function useUpdateSkillSchedule(
	onSuccess?: (result: SkillScheduleUpdateResult) => void,
) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (input: Parameters<typeof osApi.skills.updateSchedule>[0]) =>
			osApi.skills.updateSchedule(input),
		onSuccess: (result) => onSuccess?.(result),
		onSettled: () => {
			void queryClient.invalidateQueries({
				queryKey: osQuery.osWorkspaces.schedules.key(),
			});
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.skillSchedules(),
			});
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			void queryClient.invalidateQueries({
				queryKey: osQuery.tedis.listSchedules.key(),
			});
		},
	});
}

/** The single fixed time-of-day a cron pins, when it pins one. */
function cronFixedTime(cron: string): { hour: number; minute: number } | null {
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) return null;
	const [minute, hour] = fields;
	if (!/^\d+$/.test(minute!) || !/^\d+$/.test(hour!)) return null;
	const m = Number(minute);
	const h = Number(hour);
	return m <= 59 && h <= 23 ? { hour: h, minute: m } : null;
}

/** Swap only the minute and hour fields; the day pattern is preserved. */
function retimedCron(cron: string, hour: number, minute: number): string {
	const fields = cron.trim().split(/\s+/);
	fields[0] = String(minute);
	fields[1] = String(hour);
	return fields.join(" ");
}

/** Plain-English confirmation for the status line under a schedule row. */
export function scheduleUpdateConfirmation(
	result: SkillScheduleUpdateResult,
	timezone: string,
	pausedTediName: string | null | undefined,
): string {
	if (!result.scheduleEnabled) {
		return result.changed
			? "Off — it will not run again until you turn it back on."
			: "Already off — it was not running.";
	}
	if (pausedTediName) {
		return `${result.changed ? "Schedule saved" : "Already set"}. Paused with ${pausedTediName}.`;
	}
	const next = result.nextFireAt
		? ` Next run ${formatScheduleTimestamp(result.nextFireAt)}.`
		: "";
	return `${result.changed ? "On" : "Already set"}. ${scheduleText(result.cron, result.nextFireAt, timezone, result.runsAt)}.${next}`;
}

const pad = (value: number) => String(value).padStart(2, "0");

export function SkillSchedulePreview({
	cron,
	runsAt,
}: {
	cron: string;
	runsAt?: WorkspaceSkillRunsAt;
}) {
	const timeZone = runsAt?.timeZone ?? "UTC";
	let next: string | null = null;
	try {
		if (cron) next = nextSkillScheduleFireAt(cron, Date.now(), runsAt);
	} catch {
		// An incomplete or invalid schedule has no preview.
	}
	return (
		<Text as="p" role="label" tone="secondary" aria-live="polite">
			{next ? (
				<>
					Next run:{" "}
					<time dateTime={next}>
						{formatDateTime(next, {
							dateStyle: "full",
							timeStyle: "short",
							timeZone,
						})}
					</time>{" "}
					({timeZone})
				</>
			) : (
				"Enter a valid schedule to preview its next run."
			)}
		</Text>
	);
}

/**
 * Edit saved local slots or convert a simple UTC schedule. Custom UTC
 * schedules still use the five-field editor.
 */
export function SkillScheduleDialog({
	schedule,
	timeZone,
	pausedTediName,
	canEditDelivery = false,
	close,
}: {
	schedule: SkillSchedule & { reportDelivery?: SkillReportDelivery };
	/**
	 * The person's time zone. A schedule that runs at one time on every day or
	 * on named weekdays is read and set as a local time.
	 */
	timeZone: string;
	pausedTediName?: string | null;
	canEditDelivery?: boolean;
	close: () => void;
}) {
	const fixed = cronFixedTime(schedule.cron);
	const [local] = useState(() => {
		if (schedule.runsAt) return schedule.runsAt;
		const next = Date.parse(schedule.nextFireAt);
		return localSlotsFromCron(
			schedule.cron,
			timeZone,
			new Date(Number.isFinite(next) && next > Date.now() ? next : Date.now()),
		);
	});
	const [times, setTimes] = useState(
		() =>
			local?.times ??
			(fixed ? [`${pad(fixed.hour)}:${pad(fixed.minute)}`] : []),
	);
	const [cron, setCron] = useState(schedule.cron);
	const [zone, setZone] = useState(local?.timeZone ?? timeZone);
	const [days, setDays] = useState(local?.days);
	const daysKey = (value: readonly number[] | null | undefined) =>
		value ? [...value].sort().join() : "";
	// Days set by an agent, such as Monday and Thursday, stay on offer.
	const dayOptions = SCHEDULE_DAYS.some(
		(option) => daysKey(option.days) === daysKey(local?.days),
	)
		? SCHEDULE_DAYS
		: [
				...SCHEDULE_DAYS,
				{
					value: "saved",
					label: daysPhrase(local?.days ?? []),
					days: local?.days ?? null,
				},
			];
	const [startDate, setStartDate] = useState(local?.startDate ?? "");
	const [delivery, setDelivery] = useState(schedule.reportDelivery ?? null);
	const [deliveryChanged, setDeliveryChanged] = useState(false);
	const recipients = useReportRecipients(
		delivery?.workspaceId ?? "",
		schedule.tediId,
		canEditDelivery,
	);
	const update = useUpdateSkillSchedule(close);
	const runsAt = local
		? WorkspaceSkillRunsAtSchema.safeParse({
				...local,
				days,
				times,
				timeZone: zone,
				startDate: startDate || undefined,
			}).data
		: undefined;
	const [hour, minute] = (times[0] ?? "").split(":").map(Number);
	const draft = fixed
		? retimedCron(schedule.cron, hour ?? 0, minute ?? 0)
		: cron.trim();
	const invalidTime = times.some((time) => !time) || (!!local && !runsAt);
	const invalid =
		invalidTime ||
		(deliveryChanged && !!delivery && !recipients.query.isSuccess);
	const utcWords = (value: string) => {
		const { text, zone } = scheduleInWords(value, "UTC", {
			locale: osLocale(),
		});
		return text
			? `${text}${zone === "local" ? " UTC" : ""}`
			: "Custom schedule";
	};
	const submit = () => {
		if (update.isPending || invalid) return;
		if (!runsAt && draft === schedule.cron && !deliveryChanged) return close();
		update.mutate({
			id: schedule.skillId,
			...(runsAt ? { runsAt } : draft !== schedule.cron ? { cron: draft } : {}),
			...(deliveryChanged ? { reportDelivery: delivery } : {}),
		});
	};
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !update.isPending) close();
			}}
		>
			<DialogContent showCloseButton={!update.isPending}>
				<DialogHeader>
					<DialogTitle>Change schedule</DialogTitle>
					<DialogDescription>
						{local && !schedule.runsAt
							? `Save to keep the schedule at the same time in ${local.timeZone} when the clocks change.`
							: "The change is saved as a new version of the skill."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid max-h-[70dvh] gap-4 overflow-y-auto"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					{local || fixed ? (
						<div className="grid gap-2">
							{local ? (
								<KumoSelect<string>
									label="Days"
									value={
										dayOptions.find(
											(option) => daysKey(option.days) === daysKey(days),
										)!.value
									}
									items={dayOptions}
									disabled={update.isPending}
									onValueChange={(value) =>
										setDays(
											dayOptions.find((option) => option.value === value)
												?.days ?? undefined,
										)
									}
								/>
							) : null}
							{times.map((time, index) => (
								<Input
									key={index}
									label={
										times.length > 1
											? `Time ${index + 1}`
											: local
												? "Time"
												: "Time (UTC)"
									}
									type="time"
									value={time}
									onChange={(event) => {
										const value = event.target.value;
										setTimes(
											times.map((item, i) => (i === index ? value : item)),
										);
									}}
									disabled={update.isPending}
									autoFocus={index === 0}
								/>
							))}
							{local ? (
								<>
									<Input
										label="Time zone"
										value={zone}
										onChange={(event) => setZone(event.target.value)}
										disabled={update.isPending}
									/>
									<Input
										label="Run on or after (optional)"
										type="date"
										value={startDate}
										onChange={(event) => setStartDate(event.target.value)}
										disabled={update.isPending}
									/>
								</>
							) : null}
							<Text role="label" tone="secondary">
								{invalidTime
									? "Enter a valid time, time zone and first date."
									: `${runsAt ? localScheduleText(runsAt) : utcWords(draft)}.`}
							</Text>
						</div>
					) : (
						<div className="grid gap-2">
							<Label htmlFor="schedule-cron">Schedule (UTC)</Label>
							<Input
								id="schedule-cron"
								value={cron}
								onChange={(event) => setCron(event.target.value)}
								placeholder="0 9 * * 1"
								disabled={update.isPending}
								autoFocus
							/>
							<Text role="label" tone="secondary">
								Five fields: minute, hour, day of month, month, weekday — e.g.{" "}
								<code>0 9 * * 1-5</code> for weekdays at 9 AM.
							</Text>
						</div>
					)}
					{pausedTediName ? (
						<Text role="label" tone="secondary">
							Paused with {pausedTediName}
						</Text>
					) : (
						<SkillSchedulePreview
							cron={invalidTime ? "" : draft}
							runsAt={runsAt}
						/>
					)}
					{canEditDelivery ? (
						<SkillReportDeliveryFields
							open
							value={delivery}
							onChange={(next) => {
								setDelivery(next);
								setDeliveryChanged(true);
							}}
							recipients={recipients}
							disabled={update.isPending}
						/>
					) : null}
					{update.isError && (
						<Alert variant="destructive">
							<AlertTitle>Schedule not updated</AlertTitle>
							<AlertDescription>
								{errorMessage(update.error, "The schedule could not be saved.")}
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={update.isPending}
							onClick={close}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={update.isPending || invalid}>
							{update.isPending ? "Saving…" : "Save"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

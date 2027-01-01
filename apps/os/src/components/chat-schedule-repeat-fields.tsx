import { germanCopy } from "@/shared/os-copy-de";
import {
	ChatCalendarRepeatSchema,
	chatScheduleEditFields,
	type ChatCalendarRepeat,
	type OsChatSchedule,
	type OsChatScheduleChange,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	CHAT_SCHEDULE_DAYS,
	CHAT_SCHEDULE_WEEKDAYS,
	localClock,
} from "@tedix/api-contract/utils/chat-schedule-time";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { osTimeZone } from "@/lib/format";

const units = { minute: 1, hour: 60, day: 1_440 } as const;
const unitsLabels = { minute: "minutes", hour: "hours", day: "days" };
const modes = {
	interval: "Every N minutes, hours or days",
	weekly: "Weekly",
	monthly: "Day of the month",
};
type RepeatDraft = {
	mode: keyof typeof modes;
	every: string;
	unit: keyof typeof units;
	days: number[];
	day: string;
	time: string;
};
type Timings = Omit<
	Extract<OsChatScheduleChange, { action: "edit" }>,
	"action" | "text"
>;
type RepeatSchedule = Pick<
	OsChatSchedule,
	"repeatMinutes" | "calendarRepeat" | "timeZone" | "scheduledAt" | "nextRunAt"
>;

export function chatRepeatTimeZone(item: RepeatSchedule): string {
	return (
		item.timeZone ??
		(item.calendarRepeat
			? "UTC"
			: (osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone))
	);
}

export function chatRepeatDraft(item: RepeatSchedule): RepeatDraft {
	const minutes = item.repeatMinutes ?? 60;
	const unit =
		minutes % units.day === 0
			? "day"
			: minutes % units.hour === 0
				? "hour"
				: "minute";
	const calendar = item.calendarRepeat;
	const at = item.scheduledAt ?? item.nextRunAt;
	return {
		mode: calendar?.frequency ?? "interval",
		every: String(minutes / units[unit]),
		unit,
		days:
			calendar?.frequency === "weekly"
				? [...calendar.days].sort((a, b) => a - b)
				: [...CHAT_SCHEDULE_WEEKDAYS],
		day: calendar?.frequency === "monthly" ? String(calendar.day) : "1",
		time:
			calendar?.time ??
			(at && unit === "day"
				? localClock(Date.parse(at), chatRepeatTimeZone(item)).slice(11)
				: "09:00"),
	};
}

export function chatRepeatTiming(
	draft: RepeatDraft,
): { repeatMinutes: number } | { calendarRepeat: ChatCalendarRepeat } | null {
	if (draft.mode === "interval") {
		const repeatMinutes = Number(draft.every) * units[draft.unit];
		return chatScheduleEditFields.repeatMinutes.safeParse(repeatMinutes).success
			? { repeatMinutes }
			: null;
	}
	const calendar = ChatCalendarRepeatSchema.safeParse(
		draft.mode === "weekly"
			? { frequency: "weekly", time: draft.time, days: draft.days }
			: { frequency: "monthly", time: draft.time, day: Number(draft.day) },
	);
	return calendar.success ? { calendarRepeat: calendar.data } : null;
}

export function chatRepeatEdit(
	item: RepeatSchedule,
	draft: RepeatDraft,
): Timings | null {
	if (!item.calendarRepeat && item.repeatMinutes === null) return {};
	const timing = chatRepeatTiming(draft);
	if (!timing) return null;
	if ("calendarRepeat" in timing) {
		const start = chatRepeatDraft(item);
		const unchanged =
			start.mode === draft.mode &&
			start.time === draft.time &&
			(draft.mode === "weekly"
				? start.days.join() === draft.days.join()
				: start.day === draft.day);
		return unchanged ? {} : timing;
	}
	const { repeatMinutes } = timing;
	const intervalChanged = repeatMinutes !== item.repeatMinutes;
	const timeChanged =
		draft.unit === "day" &&
		(intervalChanged || draft.time !== chatRepeatDraft(item).time);
	if (timeChanged && !chatScheduleEditFields.time.safeParse(draft.time).success)
		return null;
	return {
		...(intervalChanged ? { repeatMinutes } : {}),
		...(timeChanged ? { time: draft.time } : {}),
	};
}

export function ChatScheduleRepeatFields({
	value,
	timeZone,
	onChange,
	showIntervalTime = true,
	disabled = false,
}: {
	value: RepeatDraft;
	timeZone: string;
	onChange: (value: RepeatDraft) => void;
	showIntervalTime?: boolean;
	disabled?: boolean;
}) {
	const change = (patch: Partial<RepeatDraft>) =>
		onChange({ ...value, ...patch });
	return (
		<div className="grid gap-2">
			<KumoSelect
				aria-label="Repeat"
				disabled={disabled}
				size="sm"
				value={value.mode}
				onValueChange={(mode) =>
					mode && change({ mode: mode as RepeatDraft["mode"] })
				}
				items={modes}
			/>
			{value.mode === "weekly" && (
				<Checkbox.Group
					legend="On these days"
					disabled={disabled}
					className="gap-1"
					value={value.days.map(String)}
					onValueChange={(days) =>
						change({ days: days.map(Number).sort((a, b) => a - b) })
					}
				>
					{([1, 2, 3, 4, 5, 6, 0] as const).map((day) => (
						<Checkbox.Item
							key={day}
							value={String(day)}
							label={CHAT_SCHEDULE_DAYS[day]}
						/>
					))}
				</Checkbox.Group>
			)}
			{value.mode === "monthly" && (
				<div className="flex items-center gap-2">
					<Text role="caption" tone="secondary">
						Day of the month
					</Text>
					<Input
						aria-label="Day of the month"
						disabled={disabled}
						className="w-16"
						type="number"
						min={1}
						max={31}
						size="sm"
						value={value.day}
						onChange={(event) => change({ day: event.target.value })}
					/>
				</div>
			)}
			{value.mode === "interval" && (
				<div className="flex items-center gap-2">
					<Text role="caption" tone="secondary">
						Every
					</Text>
					<Input
						aria-label="Repeat every"
						disabled={disabled}
						className="w-16"
						inputMode="numeric"
						size="sm"
						value={value.every}
						onChange={(event) => change({ every: event.target.value })}
					/>
					<KumoSelect
						aria-label="Unit"
						disabled={disabled}
						size="sm"
						value={value.unit}
						onValueChange={(unit) =>
							unit && change({ unit: unit as RepeatDraft["unit"] })
						}
						items={unitsLabels}
					/>
				</div>
			)}
			{(value.mode !== "interval" ||
				(showIntervalTime && value.unit === "day")) && (
				<div className="flex flex-wrap items-center gap-2">
					<Text role="caption" tone="secondary">
						Time ({timeZone})
					</Text>
					<Input
						aria-label="Time of day"
						disabled={disabled}
						type="time"
						size="sm"
						value={value.time}
						onChange={(event) => change({ time: event.target.value })}
					/>
				</div>
			)}
		</div>
	);
}

export function ChatScheduleOnlyChanges({
	checked,
	onChange,
	disabled,
}: {
	checked: boolean;
	onChange: (checked: boolean) => void;
	disabled?: boolean;
}) {
	return (
		<div className="grid gap-1">
			<Checkbox
				label={germanCopy(
					"Notify me only when something changed",
					"Nur benachrichtigen, wenn sich etwas geändert hat",
				)}
				checked={checked}
				disabled={disabled}
				onCheckedChange={(value) => onChange(value === true)}
			/>
			<Text role="caption" tone="secondary">
				{germanCopy(
					"You still hear about failed runs, approvals and results that can’t be compared. Every result is kept in this chat.",
					"Fehlgeschlagene Läufe, Freigaben und nicht vergleichbare Ergebnisse meldet Tedix trotzdem. Jedes Ergebnis bleibt in diesem Chat.",
				)}
			</Text>
		</div>
	);
}

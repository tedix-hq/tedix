import { useOsFormattingPreferences } from "@/lib/format";
import {
	DatePicker as KumoDatePicker,
	type DatePickerProps,
} from "@cloudflare/kumo/components/date-picker";
import { CalendarBlankIcon, XIcon } from "@phosphor-icons/react";
import { useId, useState } from "react";

import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { absoluteDate, absoluteTime, formatDateTime } from "@/lib/time";
import { cn } from "@/lib/utils";

function DatePicker(props: DatePickerProps) {
	useOsFormattingPreferences();
	const timeZone = props.timeZone;
	return (
		<KumoDatePicker
			{...props}
			formatters={{
				formatCaption: (date) =>
					formatDateTime(date, { month: "long", year: "numeric", timeZone }),
				formatDay: (date) => formatDateTime(date, { day: "numeric", timeZone }),
				formatMonthDropdown: (date) =>
					formatDateTime(date, { month: "long", timeZone }),
				formatWeekdayName: (date) =>
					formatDateTime(date, { weekday: "short", timeZone }),
				formatYearDropdown: (date) =>
					formatDateTime(date, { year: "numeric", timeZone }),
				...props.formatters,
			}}
		/>
	);
}

const dateTriggerClassName =
	"inline-flex h-9 min-w-0 flex-1 items-center justify-between gap-2 rounded-lg bg-kumo-base px-3 text-left font-normal type-tedix-body text-kumo-default shadow-none ring ring-kumo-line max-sm:min-h-11 coarse:min-h-11 focus:outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus disabled:cursor-not-allowed disabled:opacity-50";
const clearDateClassName =
	"shrink-0 max-sm:min-h-11 max-sm:min-w-11 coarse:min-h-11 coarse:min-w-11";

type DateControlProps = {
	id?: string;
	disabled?: boolean;
	placeholder?: string;
	className?: string;
	"aria-label": string;
	"aria-describedby"?: string;
	"aria-invalid"?: boolean;
};

type DateOnlyPickerProps = DateControlProps & {
	/** Calendar day as YYYY-MM-DD, or an empty string. */
	value: string;
	onChange: (value: string) => void;
	onBlur?: () => void;
	min?: string;
	max?: string;
	clearable?: boolean;
};

function DateOnlyPicker({
	id,
	value,
	onChange,
	onBlur,
	min,
	max,
	disabled,
	clearable = true,
	placeholder = "Choose a date",
	className,
	"aria-label": ariaLabel,
	"aria-describedby": ariaDescribedBy,
	"aria-invalid": ariaInvalid,
}: DateOnlyPickerProps) {
	useOsFormattingPreferences();
	const [open, setOpen] = useState(false);
	const valueId = useId();
	// Keep date-only strings on the same calendar day in every browser zone.
	const selected = value ? new Date(`${value}T00:00:00Z`) : undefined;
	const firstDay = min ? new Date(`${min}T00:00:00Z`) : undefined;
	const lastDay = max ? new Date(`${max}T00:00:00Z`) : undefined;
	const unavailable = [
		...(firstDay ? [{ before: firstDay }] : []),
		...(lastDay ? [{ after: lastDay }] : []),
	];

	return (
		<div className={cn("flex min-w-0 items-center gap-2", className)}>
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger
					id={id}
					aria-label={ariaLabel}
					aria-describedby={
						ariaDescribedBy ? `${valueId} ${ariaDescribedBy}` : valueId
					}
					aria-invalid={ariaInvalid || undefined}
					disabled={disabled}
					onBlur={onBlur}
					className={dateTriggerClassName}
				>
					<span
						id={valueId}
						className={cn("truncate", !value && "text-kumo-placeholder")}
					>
						{value ? absoluteDate(value) : placeholder}
					</span>
					<CalendarBlankIcon
						aria-hidden
						size={16}
						className="shrink-0 text-kumo-subtle"
					/>
				</PopoverTrigger>
				<PopoverContent align="start" className="w-auto p-0">
					<DatePicker
						mode="single"
						timeZone="UTC"
						selected={selected}
						defaultMonth={selected ?? lastDay}
						startMonth={firstDay}
						endMonth={lastDay}
						disabled={unavailable.length > 0 ? unavailable : undefined}
						onChange={(day) => {
							if (day) onChange(day.toISOString().slice(0, 10));
							setOpen(false);
						}}
					/>
				</PopoverContent>
			</Popover>
			{clearable && value && (
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label={`Clear ${ariaLabel}`}
					disabled={disabled}
					onClick={() => onChange("")}
					className={clearDateClassName}
				>
					<XIcon aria-hidden size={14} />
				</Button>
			)}
		</div>
	);
}

type DateTimePickerProps = DateControlProps & {
	/** Selected instant, or `null` for "not set". */
	value: Date | null;
	/** Receives the new instant, or `null` when the value is cleared. */
	onChange: (value: Date | null) => void;
	/** Earliest selectable instant. Days before it are disabled. */
	min?: Date;
	/** Edit the UTC wall clock instead of the browser's local wall clock. */
	timeZone?: "UTC";
};

const END_OF_DAY = "23:59";

/** Local `YYYY-MM-DD`. `toISOString()` would shift the day in any UTC offset. */
function dayKey(date: Date): string {
	return [
		String(date.getFullYear()).padStart(4, "0"),
		String(date.getMonth() + 1).padStart(2, "0"),
		String(date.getDate()).padStart(2, "0"),
	].join("-");
}

/** Local `HH:MM`, the value shape an `<input type="time">` exchanges. */
function timeKey(date: Date): string {
	return [
		String(date.getHours()).padStart(2, "0"),
		String(date.getMinutes()).padStart(2, "0"),
	].join(":");
}

function combine(day: Date, time: string, timeZone?: "UTC"): Date {
	if (timeZone === "UTC") {
		return new Date(`${day.toISOString().slice(0, 10)}T${time}:00Z`);
	}
	const [hours, minutes] = time.split(":");
	const next = new Date(day);
	next.setHours(Number(hours ?? 0), Number(minutes ?? 0), 0, 0);
	return next;
}

function clampToFloor(candidate: Date, min: Date | undefined): Date {
	if (!min || candidate.getTime() >= min.getTime()) return candidate;
	// Round the floor up to the whole minute the time field can actually express.
	const floor = new Date(min);
	if (floor.getSeconds() > 0 || floor.getMilliseconds() > 0) {
		floor.setSeconds(0, 0);
		floor.setMinutes(floor.getMinutes() + 1);
	}
	return floor;
}

function DateTimePicker({
	value,
	onChange,
	min,
	timeZone,
	disabled = false,
	placeholder = "Not set",
	className,
	id,
	"aria-label": ariaLabel,
	"aria-describedby": ariaDescribedBy,
	"aria-invalid": ariaInvalid,
}: DateTimePickerProps) {
	useOsFormattingPreferences();
	const [open, setOpen] = useState(false);
	// Survives a clear so re-picking a day keeps the wall clock the operator
	// already chose. `value` is authoritative whenever it exists.
	const [pendingTime, setPendingTime] = useState(END_OF_DAY);
	const clockTime = (date: Date) =>
		timeZone === "UTC" ? date.toISOString().slice(11, 16) : timeKey(date);
	const calendarDay = (date: Date) =>
		timeZone === "UTC" ? date.toISOString().slice(0, 10) : dayKey(date);
	const time = value ? clockTime(value) : pendingTime;
	const onFloorDay = min && value && calendarDay(value) === calendarDay(min);

	function selectDay(day: Date | undefined) {
		if (!day) return;
		onChange(clampToFloor(combine(day, time || END_OF_DAY, timeZone), min));
		setOpen(false);
	}

	function selectTime(next: string) {
		setPendingTime(next);
		// An emptied time field keeps the instant it already had; clearing the
		// value is the clear button's job, not a side effect of blanking a field.
		if (value && next) {
			onChange(clampToFloor(combine(value, next, timeZone), min));
		}
	}

	const dateLabel = value
		? timeZone === "UTC"
			? absoluteDate(value.toISOString())
			: absoluteTime(value.toISOString())
		: placeholder;

	return (
		<div
			data-slot="date-time-picker"
			className={cn("flex flex-wrap items-center gap-2", className)}
		>
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger
					id={id}
					aria-label={ariaLabel}
					aria-describedby={ariaDescribedBy}
					aria-invalid={ariaInvalid || undefined}
					disabled={disabled}
					data-slot="date-time-picker-trigger"
					className={dateTriggerClassName}
				>
					<span
						className={cn("truncate", value ? "" : "text-kumo-placeholder")}
					>
						{dateLabel}
					</span>
					<CalendarBlankIcon
						aria-hidden
						size={16}
						className="shrink-0 text-kumo-subtle"
					/>
				</PopoverTrigger>
				<PopoverContent align="start" className="w-auto p-0">
					<DatePicker
						mode="single"
						timeZone={timeZone}
						selected={value ?? undefined}
						onChange={selectDay}
						defaultMonth={value ?? min ?? undefined}
						startMonth={min}
						disabled={min ? { before: min } : undefined}
					/>
				</PopoverContent>
			</Popover>
			<Input
				type="time"
				aria-label={`${ariaLabel} time`}
				value={time}
				disabled={disabled}
				min={onFloorDay && min ? clockTime(min) : undefined}
				onChange={(event) => selectTime(event.target.value)}
				className="w-auto shrink-0"
			/>
			{value !== null && (
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label={`Clear ${ariaLabel}`}
					disabled={disabled}
					data-slot="date-time-picker-clear"
					onClick={() => onChange(null)}
					className={clearDateClassName}
				>
					<XIcon aria-hidden size={14} />
				</Button>
			)}
		</div>
	);
}

export { DateOnlyPicker, DatePicker, DateTimePicker, type DateTimePickerProps };

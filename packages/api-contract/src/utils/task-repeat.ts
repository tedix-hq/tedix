import * as z from "zod";
import { atLocalClock } from "@tedix/api-contract/utils/chat-schedule-time";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";

const DAY_MS = 86_400_000;
/** The same five-field rule tedis use, at midnight: every day, weekdays or one day of the month. */
const DAY_CRON =
	/^0 0 (?:\* \* (?:\*|[0-6](?:,[0-6])*)|(?:[1-9]|[12]\d|3[01]) \* \*)$/;

function isTimeZone(timeZone: string): boolean {
	try {
		new Intl.DateTimeFormat("en", { timeZone });
		return !/^[+-]/.test(timeZone);
	} catch {
		return false;
	}
}

const timeZone = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.refine(isTimeZone, "Use an IANA time zone such as Europe/Berlin");

export const TaskRepeatSchema = z
	.union([
		z.strictObject({
			cron: z
				.string()
				.regex(
					DAY_CRON,
					'Use "0 0 * * *" for every day, "0 0 * * 1,3" for chosen weekdays (Sunday is 0) or "0 0 15 * *" for a day of the month',
				),
			timeZone,
		}),
		z.strictObject({
			afterDoneDays: z.number().int().min(1).max(365),
			timeZone,
		}),
	])
	.describe(
		'How a task repeats. cron: "0 0 * * *" every day, "0 0 * * 1,3" chosen weekdays (Sunday is 0), "0 0 31 * *" monthly, on the last day in shorter months. afterDoneDays: that many days after it was done. One copy is open at a time; the next appears when this one is completed. A missed cron day moves the open copy to the newest due day.',
	);
export type TaskRepeat = z.infer<typeof TaskRepeatSchema>;

export const RepeatHandoffPlanSchema = z.strictObject({
	periodStart: z.iso.date(),
	firstDue: z.iso.date(),
	repeats: TaskRepeatSchema,
	description: z.string().trim().max(10_000),
	doneLooksLike: z.string().trim().min(1).max(2_000),
});

const savedRepeatHandoff = RepeatHandoffPlanSchema.extend({
	requestId: z.uuid(),
	nextId: z.uuid(),
});
export type SavedRepeatHandoff = z.infer<typeof savedRepeatHandoff>;

export function repeatHandoff(
	metadata: Record<string, unknown> | null | undefined,
) {
	return savedRepeatHandoff.safeParse(metadata?.repeatHandoff).data;
}

export function repeatHandoffDateProblem(
	oldRule: TaskRepeat,
	oldDue: string,
	plan: Pick<SavedRepeatHandoff, "periodStart" | "firstDue" | "repeats">,
	now: Date,
): string | undefined {
	const { periodStart, firstDue, repeats } = plan;
	if (periodStart <= oldDue)
		return "The new period must start after the open task’s due date.";
	if ("cron" in oldRule && nextRepeatDay(oldRule, oldDue) < periodStart)
		return "Another task is due before the new period. Finish this task and review the handoff from the next one.";
	if (firstDue < periodStart || firstDue < dayIn(repeats.timeZone, now))
		return "Choose a first due date in the new period, today or later.";
	if (
		"cron" in repeats &&
		nextRepeatDay(repeats, moveDay(firstDue, -1)) !== firstDue
	)
		return "The first due date must match the new repeat days.";
}

/** The rule on a stored task, or null when it does not repeat. */
export function taskRepeat(
	metadata: Record<string, unknown> | null | undefined,
): TaskRepeat | null {
	return TaskRepeatSchema.safeParse(metadata?.repeats).data ?? null;
}

/**
 * The rule on a task one tedi does again and again. `series` is the finished
 * task it began with, which every run points back to. Null for a person's task,
 * and for a one-time task that was only handed to a tedi later.
 */
export function tediRepeat(task: {
	executorType?: string | null;
	metadata?: Record<string, unknown> | null;
}): { repeat: TaskRepeat; series: string; paused: boolean } | null {
	const repeat = taskRepeat(task.metadata);
	const series = task.metadata?.repeatSeries;
	return repeat && task.executorType === "tedi" && typeof series === "string"
		? { repeat, series, paused: task.metadata?.repeatsPaused === true }
		: null;
}

/** When a tedi may start on a due day: as the day begins in the rule's time zone. */
export function repeatStart(repeat: TaskRepeat, day: string): string {
	return new Date(atLocalClock(`${day}T00:00`, repeat.timeZone)).toISOString();
}

/** The calendar day it is in a time zone, as YYYY-MM-DD. */
export function dayIn(timeZone: string, at: Date): string {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-GB", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		})
			.formatToParts(at)
			.map(({ type, value }) => [type, value]),
	);
	return `${parts.year}-${parts.month}-${parts.day}`;
}

export function moveDay(day: string, days: number): string {
	return new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
}

/** The first due day after `day`. Days are plain calendar days, so no clock change moves them. */
export function nextRepeatDay(repeat: TaskRepeat, day: string): string {
	if ("afterDoneDays" in repeat) return moveDay(day, repeat.afterDoneDays);
	const monthDay = Number(repeat.cron.split(" ")[2]);
	if (monthDay > 28) {
		// A month without this day uses its last one.
		const [year, month] = day.split("-").map(Number) as [number, number];
		for (const ahead of [0, 1]) {
			const last = new Date(Date.UTC(year, month + ahead, 0));
			last.setUTCDate(Math.min(monthDay, last.getUTCDate()));
			const found = last.toISOString().slice(0, 10);
			if (found > day) return found;
		}
	}
	return nextSkillScheduleFireAt(repeat.cron, Date.parse(day)).slice(0, 10);
}

/** The due day an open task belongs on today: a missed one moves on, and none pile up. */
export function currentRepeatDay(
	repeat: TaskRepeat,
	due: string,
	today: string,
): string {
	if ("afterDoneDays" in repeat) return due;
	let current = due;
	for (let next = nextRepeatDay(repeat, due); next <= today;) {
		current = next;
		next = nextRepeatDay(repeat, next);
	}
	return current;
}

/** The due day of a paused task that goes on: a day that passed is left out. */
export function resumedRepeatDay(
	repeat: TaskRepeat,
	due: string,
	today: string,
): string {
	if (due >= today) return due;
	return "afterDoneDays" in repeat
		? today
		: nextRepeatDay(repeat, moveDay(today, -1));
}

const DAY_NAMES = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
];

export function ordinal(day: number): string {
	const tail = day % 100;
	if (tail >= 11 && tail <= 13) return `${day}th`;
	return `${day}${["th", "st", "nd", "rd"][day % 10] ?? "th"}`;
}

export function daysPhrase(days: readonly number[]): string {
	if (days.length === 7) return "Every day";
	if (days.join() === "1,2,3,4,5") return "Every weekday";
	if (days.join() === "0,6") return "Every Saturday and Sunday";
	// Read Monday first; Sunday closes the week.
	const names = [...days]
		.sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7))
		.map((day) => DAY_NAMES[day]!);
	if (names.length === 1) return `Every ${names[0]}`;
	return `Every ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "Every Monday", "Every month on the 31st", "3 days after it is done". */
export function repeatText(repeat: TaskRepeat): string {
	if ("afterDoneDays" in repeat)
		return `${repeat.afterDoneDays} ${repeat.afterDoneDays === 1 ? "day" : "days"} after it is done`;
	const [, , dayOfMonth, , dayOfWeek] = repeat.cron.split(" ") as string[];
	if (dayOfMonth !== "*")
		return `Every month on the ${ordinal(Number(dayOfMonth))}${
			Number(dayOfMonth) > 28 ? ", or the last day" : ""
		}`;
	return daysPhrase(
		dayOfWeek === "*"
			? [0, 1, 2, 3, 4, 5, 6]
			: [...new Set(dayOfWeek!.split(",").map(Number))].sort((a, b) => a - b),
	);
}

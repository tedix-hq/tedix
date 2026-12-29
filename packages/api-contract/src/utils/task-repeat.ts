import * as z from "zod";
import { nextSkillScheduleFireAt } from "./cron-schedule";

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
		'How a person\'s task repeats. cron: "0 0 * * *" every day, "0 0 * * 1,3" chosen weekdays (Sunday is 0), "0 0 31 * *" monthly, on the last day in shorter months. afterDoneDays: that many days after it was done. One copy is open at a time; the next appears when this one is completed. A missed cron day moves the open copy to the newest due day.',
	);
export type TaskRepeat = z.infer<typeof TaskRepeatSchema>;

/** The rule on a stored task, or null when it does not repeat. */
export function taskRepeat(
	metadata: Record<string, unknown> | null | undefined,
): TaskRepeat | null {
	return TaskRepeatSchema.safeParse(metadata?.repeats).data ?? null;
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

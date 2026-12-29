import {
	nextRepeatDay,
	type TaskRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import { osTimeZone } from "@/lib/format";
import { daysPhrase, ordinal } from "@/lib/skill-schedule-words";
import { workDate } from "@/lib/work-detail";

export type RepeatMode =
	| "none"
	| "daily"
	| "weekdays"
	| "weekly"
	| "days"
	| "monthly"
	| "after";

/** What the person has chosen in the form, before it becomes a rule. */
export type RepeatChoice = {
	mode: RepeatMode;
	days: number[];
	/** Kept from a saved rule; a new choice takes the day of the due date. */
	monthDay?: number;
	afterDoneDays: string;
};

export const NO_REPEAT: RepeatChoice = {
	mode: "none",
	days: [],
	afterDoneDays: "7",
};

const weekday = (day: string) => new Date(Date.parse(day)).getUTCDay();
const monthDay = (day: string) => Number(day.slice(8, 10));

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

export function repeatChoice(repeat: TaskRepeat | null): RepeatChoice {
	if (!repeat) return NO_REPEAT;
	if ("afterDoneDays" in repeat)
		return {
			...NO_REPEAT,
			mode: "after",
			afterDoneDays: String(repeat.afterDoneDays),
		};
	const [, , dayOfMonth, , dayOfWeek] = repeat.cron.split(" ") as string[];
	if (dayOfMonth !== "*")
		return { ...NO_REPEAT, mode: "monthly", monthDay: Number(dayOfMonth) };
	if (dayOfWeek === "*") return { ...NO_REPEAT, mode: "daily" };
	const days = dayOfWeek!.split(",").map(Number);
	return {
		...NO_REPEAT,
		mode: dayOfWeek === "1,2,3,4,5" ? "weekdays" : "days",
		days,
	};
}

/** The rule for a choice; undefined while something it needs is missing. */
export function chosenRepeat(
	choice: RepeatChoice,
	dueDate: string,
): TaskRepeat | null | undefined {
	if (choice.mode === "none") return null;
	const timeZone =
		osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	if (choice.mode === "after") {
		const afterDoneDays = Number(choice.afterDoneDays);
		return Number.isInteger(afterDoneDays) &&
			afterDoneDays >= 1 &&
			afterDoneDays <= 365
			? { afterDoneDays, timeZone }
			: undefined;
	}
	if (!dueDate) return undefined;
	const cron = (dayOfMonth: string, dayOfWeek: string) => ({
		cron: `0 0 ${dayOfMonth} * ${dayOfWeek}`,
		timeZone,
	});
	switch (choice.mode) {
		case "daily":
			return cron("*", "*");
		case "weekdays":
			return cron("*", "1,2,3,4,5");
		case "weekly":
			return cron("*", String(weekday(dueDate)));
		case "monthly":
			return cron(String(choice.monthDay ?? monthDay(dueDate)), "*");
		case "days":
			return choice.days.length
				? cron("*", [...choice.days].sort((a, b) => a - b).join(","))
				: undefined;
	}
}

export function repeatOptions(choice: RepeatChoice, dueDate: string) {
	return [
		{ value: "none", label: "Does not repeat" },
		{ value: "daily", label: "Every day" },
		{ value: "weekdays", label: "Every weekday" },
		{
			value: "weekly",
			label: dueDate ? daysPhrase([weekday(dueDate)]) : "Every week",
		},
		{ value: "days", label: "On chosen days of the week" },
		{
			value: "monthly",
			label:
				choice.monthDay || dueDate
					? `Every month on the ${ordinal(choice.monthDay ?? monthDay(dueDate))}`
					: "Every month",
		},
		{ value: "after", label: "Some days after it is done" },
	] satisfies { value: RepeatMode; label: string }[];
}

/** "The next one is due Thu Jan 7", to check a choice before saving. */
export function nextCopyText(repeat: TaskRepeat, dueDate: string): string {
	return "afterDoneDays" in repeat
		? `The next one is due ${repeatText(repeat)}.`
		: `After the one due ${workDate(dueDate)}, the next is due ${workDate(nextRepeatDay(repeat, dueDate))}.`;
}

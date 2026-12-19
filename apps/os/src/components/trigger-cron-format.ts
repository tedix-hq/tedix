import { OS_COPY } from "@/shared/os-copy";

const DAY_NAMES = OS_COPY.weekdays;

const DAY_ALIASES: Record<string, number> = {
	sun: 0,
	mon: 1,
	tue: 2,
	wed: 3,
	thu: 4,
	fri: 5,
	sat: 6,
};

function parseDayToken(token: string): number | null {
	if (/^\d+$/.test(token)) {
		const value = Number(token);
		// Both 0 and 7 mean Sunday in cron.
		return value <= 7 ? value % 7 : null;
	}
	const alias = DAY_ALIASES[token.slice(0, 3).toLowerCase()];
	return alias === undefined ? null : alias;
}

function dayName(day: number): string {
	return DAY_NAMES[day] ?? "?";
}

/** "9 AM", "6:30 PM", "12 AM" — the OS 12-hour dialect without :00 noise. */
function timeOfDay(hour: number, minute: number): string {
	const suffix = hour < 12 ? "AM" : "PM";
	const displayHour = hour % 12 === 0 ? 12 : hour % 12;
	return minute === 0
		? `${displayHour} ${suffix}`
		: `${displayHour}:${String(minute).padStart(2, "0")} ${suffix}`;
}

function dowPhrase(dow: string): string | null {
	const range = /^([^,\-\s]+)-([^,\-\s]+)$/.exec(dow);
	if (range?.[1] !== undefined && range[2] !== undefined) {
		const from = parseDayToken(range[1]);
		const to = parseDayToken(range[2]);
		if (from === null || to === null) return null;
		if (from === 1 && to === 5) return "weekdays";
		return `${dayName(from)} through ${dayName(to)}`;
	}
	if (dow.includes(",")) {
		const days: number[] = [];
		for (const token of dow.split(",")) {
			const day = parseDayToken(token);
			if (day === null) return null;
			days.push(day);
		}
		const unique = new Set(days);
		if (unique.size === 2 && unique.has(0) && unique.has(6)) return "weekends";
		return `on ${days.map(dayName).join(", ")}`;
	}
	const day = parseDayToken(dow);
	return day === null ? null : `weekly on ${dayName(day)}`;
}

/**
 * Human-readable cadence for common five-field cron expressions. Expressions
 * the formatter does not fully understand are returned unchanged.
 */
export function cronToHuman(cron: string): string {
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) return cron;
	const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
		string,
		string,
		string,
		string,
		string,
	];
	if (month !== "*") return cron;

	const minuteStep = /^\*\/(\d+)$/.exec(minute)?.[1];
	const hourStep = /^\*\/(\d+)$/.exec(hour)?.[1];
	const fixedMinute = /^\d+$/.test(minute) ? Number(minute) : null;
	const fixedHour = /^\d+$/.test(hour) ? Number(hour) : null;
	if (fixedMinute !== null && fixedMinute > 59) return cron;
	if (fixedHour !== null && fixedHour > 23) return cron;

	if (dayOfMonth === "*" && dayOfWeek === "*") {
		if (minute === "*" && hour === "*") return "every minute";
		if (minuteStep && hour === "*") return `every ${minuteStep} minutes`;
		if (fixedMinute !== null && hour === "*") {
			return `hourly at :${String(fixedMinute).padStart(2, "0")}`;
		}
		if (fixedMinute === 0 && hourStep) return `every ${hourStep} hours`;
		if (fixedMinute !== null && fixedHour !== null) {
			return `daily at ${timeOfDay(fixedHour, fixedMinute)}`;
		}
		return cron;
	}

	if (fixedMinute === null || fixedHour === null) return cron;
	const at = timeOfDay(fixedHour, fixedMinute);
	if (dayOfMonth === "*") {
		const phrase = dowPhrase(dayOfWeek);
		return phrase === null ? cron : `${phrase} at ${at}`;
	}
	if (dayOfWeek === "*" && /^\d+$/.test(dayOfMonth)) {
		return `monthly on day ${Number(dayOfMonth)} at ${at}`;
	}
	// Combined day-of-month + day-of-week semantics are OR in cron — too
	// subtle to paraphrase.
	return cron;
}

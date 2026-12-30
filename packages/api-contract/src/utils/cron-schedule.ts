import type { WorkspaceSkillRunsAt } from "../schemas/os-workspace-schedules";

type CronField = Set<number>;
type ParsedCron = {
	minute: CronField;
	hour: CronField;
	dayOfMonth: CronField;
	month: CronField;
	dayOfWeek: CronField;
	dayOfMonthWildcard: boolean;
	dayOfWeekWildcard: boolean;
};

const GREGORIAN_CALENDAR_CYCLE_DAYS = 400 * 365 + 97;
const CRON_PART_RE = /^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/;

function parseField(
	source: string,
	minimum: number,
	maximum: number,
	dayOfWeek = false,
): CronField {
	const values = new Set<number>();
	for (const part of source.split(",")) {
		if (!CRON_PART_RE.test(part)) throw new Error(`invalid cron token ${part}`);
		const [rangeSource, stepSource] = part.split("/");
		const step = stepSource === undefined ? 1 : Number(stepSource);
		if (!Number.isInteger(step) || step < 1) throw new Error("invalid step");
		let start: number;
		let end: number;
		if (rangeSource === "*") {
			start = minimum;
			end = maximum;
		} else if (rangeSource?.includes("-")) {
			const [startSource, endSource] = rangeSource.split("-");
			start = Number(startSource);
			end = Number(endSource);
		} else {
			start = Number(rangeSource);
			end = stepSource === undefined ? start : maximum;
		}
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < minimum ||
			end > maximum ||
			start > end
		) {
			throw new Error("value outside allowed range");
		}
		for (let value = start; value <= end; value += step) {
			values.add(dayOfWeek && value === 7 ? 0 : value);
		}
	}
	if (values.size === 0) throw new Error("empty field");
	return values;
}

function parseCron(cron: string): ParsedCron {
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) {
		throw new Error("cron must contain exactly five UTC fields");
	}
	return {
		minute: parseField(fields[0]!, 0, 59),
		hour: parseField(fields[1]!, 0, 23),
		dayOfMonth: parseField(fields[2]!, 1, 31),
		month: parseField(fields[3]!, 1, 12),
		dayOfWeek: parseField(fields[4]!, 0, 7, true),
		dayOfMonthWildcard: fields[2]!.startsWith("*"),
		dayOfWeekWildcard: fields[4]!.startsWith("*"),
	};
}

function matchesCronDay(date: Date, parsed: ParsedCron): boolean {
	const dayOfMonthMatches = parsed.dayOfMonth.has(date.getUTCDate());
	const dayOfWeekMatches = parsed.dayOfWeek.has(date.getUTCDay());
	const dayMatches =
		parsed.dayOfMonthWildcard || parsed.dayOfWeekWildcard
			? dayOfMonthMatches && dayOfWeekMatches
			: dayOfMonthMatches || dayOfWeekMatches;
	return dayMatches && parsed.month.has(date.getUTCMonth() + 1);
}

/** Whether the schedule has at most one slot on any calendar day. */
export function skillScheduleRunsAtMostOnceDaily(
	cron: string,
	runsAt?: WorkspaceSkillRunsAt | null,
): boolean {
	if (runsAt) return new Set(runsAt.times).size === 1;
	try {
		const { minute, hour } = parseCron(cron);
		return minute.size === 1 && hour.size === 1;
	} catch {
		// A legacy invalid schedule should not get the earlier notice.
		return false;
	}
}

export function skillScheduleFiresDaily(
	cron: string,
	firstDay: number = Date.UTC(2026, 0, 5),
): boolean {
	const DAY_MS = 24 * 60 * 60 * 1000;
	for (let day = 0; day < 14; day++) {
		const dayStart = firstDay + day * DAY_MS;
		const next = Date.parse(nextSkillScheduleFireAt(cron, dayStart - 1));
		if (next >= dayStart + DAY_MS) return false;
	}
	return true;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export function nextLocalScheduleFireAt(
	start: number,
	runsAt: WorkspaceSkillRunsAt & { dayOfMonth?: number },
): number {
	if (!Number.isFinite(start)) throw new Error("invalid start time");
	const formatter = new Intl.DateTimeFormat("en-GB", {
		timeZone: runsAt.timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	// Represent a wall clock as milliseconds on a UTC calendar for arithmetic.
	const wallClock = (at: number) => {
		const { year, month, day, hour, minute } = Object.fromEntries(
			formatter
				.formatToParts(at)
				.map(({ type, value }) => [type, Number(value)]),
		);
		return Date.UTC(year!, month! - 1, day!, hour!, minute!);
	};
	const slots = runsAt.times.map((time) => {
		const [hour, minute] = time.split(":").map(Number);
		return (hour! * 60 + minute!) * MINUTE_MS;
	});
	const today = Math.floor(wallClock(start) / DAY_MS) * DAY_MS;
	const firstDay = runsAt.startDate
		? Math.max(today, Date.parse(`${runsAt.startDate}T00:00:00Z`))
		: today;
	// Leave room for short months and for a civil date skipped by a zone change.
	const lookahead = runsAt.dayOfMonth === undefined ? 14 : 120;
	for (
		let day = firstDay;
		day <= firstDay + lookahead * DAY_MS;
		day += DAY_MS
	) {
		const date = new Date(day);
		if (
			(runsAt.days && !runsAt.days.includes(date.getUTCDay())) ||
			(runsAt.dayOfMonth !== undefined &&
				date.getUTCDate() !== runsAt.dayOfMonth)
		)
			continue;
		// Sample on both sides of the local date to get the offsets at a transition.
		const offsets = new Set(
			[day - DAY_MS, day, day + DAY_MS, day + 2 * DAY_MS].map(
				(at) => wallClock(at) - at,
			),
		);
		let next = Infinity;
		for (const slot of slots) {
			const wall = day + slot;
			const candidates = [...offsets]
				.map((offset) => wall - offset)
				.sort((a, b) => a - b);
			// When time repeats, the earliest occurrence owns the slot.
			let fire = candidates.find((candidate) => wallClock(candidate) === wall);
			if (fire === undefined) {
				// In a gap, find the first valid minute after the missing slot.
				let low = candidates[0]!;
				let high = candidates[candidates.length - 1]!;
				while (high - low > MINUTE_MS) {
					const mid = Math.floor((low + high) / (2 * MINUTE_MS)) * MINUTE_MS;
					if (wallClock(mid) < wall) low = mid;
					else high = mid;
				}
				const firstValid = wallClock(high);
				if (firstValid >= wall && firstValid < day + DAY_MS) fire = high;
			}
			if (fire !== undefined && fire > start) next = Math.min(next, fire);
		}
		if (Number.isFinite(next)) return next;
	}
	throw new Error("local schedule has no upcoming run");
}

export function nextSkillScheduleFireAt(
	cron: string,
	after: Date | string | number,
	runsAt?: WorkspaceSkillRunsAt | null,
): string {
	if (runsAt)
		return new Date(
			nextLocalScheduleFireAt(new Date(after).getTime(), runsAt),
		).toISOString();
	const parsed = parseCron(cron);
	const start = new Date(after);
	if (!Number.isFinite(start.getTime())) throw new Error("invalid start time");
	const hours = [...parsed.hour].sort((left, right) => left - right);
	const minutes = [...parsed.minute].sort((left, right) => left - right);
	const day = new Date(
		Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()),
	);
	for (let offset = 0; offset <= GREGORIAN_CALENDAR_CYCLE_DAYS; offset++) {
		if (matchesCronDay(day, parsed)) {
			for (const hour of hours) {
				for (const minute of minutes) {
					const candidate = new Date(
						Date.UTC(
							day.getUTCFullYear(),
							day.getUTCMonth(),
							day.getUTCDate(),
							hour,
							minute,
						),
					);
					if (candidate.getTime() > start.getTime()) {
						return candidate.toISOString();
					}
				}
			}
		}
		day.setUTCDate(day.getUTCDate() + 1);
	}
	throw new Error("cron has no fire time within the next 400 years");
}

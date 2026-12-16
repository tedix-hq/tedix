import { formatDateTime } from "@/lib/time";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";

export const canSchedule = (item: WorkItem) =>
	item.disposition === "proposed" || item.disposition === "accepted";
export const DAY = 86_400_000;
export const TIMELINE_HISTORY_DAYS = 30;
export const utcDay = (timestamp: number) => Math.floor(timestamp / DAY) * DAY;
const timelineDay = (date: string | null | undefined) => {
	const day = date ? utcDay(Date.parse(date)) : NaN;
	return Number.isFinite(day) ? day : undefined;
};
export const label = (value: string) =>
	value.charAt(0).toUpperCase() + value.slice(1).replaceAll("_", " ");
export const dateLabel = (value: string | number) =>
	formatDateTime(new Date(value), {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});

export function timelineBar(
	item: WorkItem & { firstAttemptStartedAt?: string | null },
	today: number,
) {
	const plannedStart = timelineDay(item.startAt);
	const target = timelineDay(item.dueDate) ?? timelineDay(item.deadline);
	const planned = plannedStart ?? target;
	if (planned !== undefined) {
		const duration =
			item.durationDays ??
			(plannedStart !== undefined && target !== undefined
				? Math.max(1, (target - plannedStart) / DAY + 1)
				: 1);
		return {
			item,
			start: planned,
			end: planned + duration * DAY,
			actual: false,
			attemptStart: undefined,
			dates: `Planned · ${dateLabel(planned)} · ${duration} ${duration === 1 ? "day" : "days"}`,
		};
	}

	const start =
		timelineDay(item.acceptedAt) ?? timelineDay(item.createdAt) ?? today;
	const finished = timelineDay(item.completedAt) ?? timelineDay(item.landedAt);
	const lastDay = Math.max(start, finished ?? today);
	const attemptStart = timelineDay(item.firstAttemptStartedAt);
	const started =
		attemptStart === undefined ? "" : ` · Started ${dateLabel(attemptStart)}`;
	return {
		item,
		start,
		end: lastDay + DAY,
		actual: true,
		attemptStart,
		dates: `Actual · ${dateLabel(start)} to ${finished === undefined ? "today" : dateLabel(lastDay)}${started}`,
	};
}

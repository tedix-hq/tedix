import type { TaskDatesMoved } from "@tedix/api-contract/schemas/workspace-unread";
import { dayKey, formatDateTime } from "@/lib/time";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";

const UUID =
	/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export function taskWorkspaceId(sourceIntentId: string | null | undefined) {
	return sourceIntentId?.match(/^workspace:([^:]+):task:/)?.[1];
}

export function plainWorkText(text: string): string {
	return text
		.replace(/\bRun [0-9a-f-]{36} failed:\s*/gi, "Last run failed: ")
		.replace(UUID, "record")
		.replace(
			/\b(?:Gmail\s+)?(?:thread|message)\s*(?:id\s*)?:?\s*[0-9a-f]{16,}\b/gi,
			"Email",
		);
}

/**
 * What the result should be, when someone described it. Accepting a task
 * without a description saves its title there, which says nothing new.
 */
export function describedDoneWhen(item: {
	title: string;
	acceptanceContract: { doneLooksLike?: string } | null;
}): string | undefined {
	const doneWhen = item.acceptanceContract?.doneLooksLike?.trim();
	return doneWhen && doneWhen !== item.title.trim() ? doneWhen : undefined;
}

export function workDate(value: string, withTime = false): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime()))
		return germanCopy("Date unavailable", "Datum nicht verfügbar");
	const zone = value.length === 10 ? { timeZone: "UTC" } : {};
	const year = { year: "numeric" } as const;
	return formatDateTime(date, {
		...zone,
		weekday: "short",
		day: "numeric",
		month: "short",
		// Without it, a date in another year reads as one in this year.
		...(formatDateTime(date, { ...zone, ...year }) !==
		formatDateTime(new Date(), year)
			? year
			: {}),
		...(withTime
			? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" as const }
			: {}),
	}).replaceAll(",", "");
}

export function workCalendarDay(value: string | null): string {
	if (!value) return "";
	if (/^\d{4}-\d{2}-\d{2}$/.test(value))
		return dayKey(value, "UTC") === value ? value : "";
	return /^\d{4}-\d{2}-\d{2}T/.test(value) ? dayKey(value) : "";
}

export function workDue(value: string, now = new Date()): string {
	const dueDay = workCalendarDay(value);
	if (!dueDay) return OS_COPY.work.noDue;
	const today = dayKey(now.toISOString());
	const days = (Date.parse(dueDay) - Date.parse(today)) / 86_400_000;
	if (days === 0) return germanCopy("due today", "heute fällig");
	if (days === 1) return germanCopy("due tomorrow", "morgen fällig");
	return days > 0
		? germanCopy(`due in ${days} days`, `in ${days} Tagen fällig`)
		: germanCopy(
				`${Math.abs(days)} ${days === -1 ? "day" : "days"} overdue`,
				`seit ${Math.abs(days)} ${days === -1 ? "Tag" : "Tagen"} überfällig`,
			);
}

/** An open task whose due day is over where the reader is. */
export function isWorkLate(
	item: {
		dueDate: string | null;
		deadline: string | null;
		disposition: string;
	},
	now = new Date(),
): boolean {
	const day = workCalendarDay(item.dueDate ?? item.deadline);
	return (
		day !== "" &&
		day < dayKey(now.toISOString()) &&
		(item.disposition === "proposed" || item.disposition === "accepted")
	);
}

/** A start date is saved as midnight UTC: it names a day, not a time. */
export function workStartDay(value: string | null): string {
	return value?.endsWith("T00:00:00.000Z")
		? value.slice(0, 10)
		: workCalendarDay(value);
}

/** "moved the due date from Wed Dec 30 to Thu Dec 31", one line per date. */
export function workDatesMoved(dates: TaskDatesMoved): string[] {
	const line = (
		name: string,
		germanName: string,
		change: { from: string | null; to: string | null } | undefined,
		day: (value: string) => string,
	) => {
		if (!change) return [];
		const [from, to] = [change.from, change.to].map(
			(value) => value && workDate(day(value)),
		);
		return [
			from && to
				? germanCopy(
						`moved the ${name} from ${from} to ${to}`,
						`hat das ${germanName} von ${from} auf ${to} verschoben`,
					)
				: to
					? germanCopy(
							`set the ${name} to ${to}`,
							`hat das ${germanName} auf ${to} gesetzt`,
						)
					: germanCopy(
							`removed the ${name} ${from ?? ""}`.trim(),
							`hat das ${germanName}${from ? ` (${from})` : ""} entfernt`,
						),
		];
	};
	return [
		...line("due date", "Fälligkeitsdatum", dates.dueDate, (value) => value),
		...line("start date", "Startdatum", dates.startAt, workStartDay),
	];
}

export type WorkChecklistUpdate = {
	metadata?: Record<string, unknown> | null;
};

export function workChecklist(
	description: string,
	updates: readonly WorkChecklistUpdate[] = [],
) {
	const lines = description.split(/\r?\n/);
	let fence = "";
	return lines.flatMap((line, index) => {
		const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
		if (marker) {
			if (!fence) fence = marker;
			else if (marker[0] === fence[0] && marker.length >= fence.length)
				fence = "";
			return [];
		}
		if (fence) return [];
		const match = line.match(/^\s*(?:[-+*]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/);
		if (!match) return [];
		const key = `${index}:${line}`;
		let checked = match[1]!.toLowerCase() === "x";
		for (const update of updates) {
			const state = update.metadata?.workChecklist;
			if (
				state &&
				typeof state === "object" &&
				!Array.isArray(state) &&
				"key" in state &&
				state.key === key &&
				"checked" in state &&
				typeof state.checked === "boolean"
			)
				checked = state.checked;
		}
		return [{ key, line: index + 1, text: match[2]!, checked }];
	});
}

/** Change prose only; preserve code and link destinations exactly. */
export function workMarkdown(content: string): string {
	let fence = "";
	return content
		.split(/\r?\n/)
		.map((line) => {
			const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
			if (marker) {
				if (!fence) fence = marker;
				else if (marker[0] === fence[0] && marker.length >= fence.length)
					fence = "";
				return line;
			}
			if (fence) return line;
			const gmail = line.match(
				/^(.*?Gmail thread:)\s*([0-9a-f]{16,})\s*[—–-]\s*(.+)$/i,
			);
			if (gmail)
				return `${gmail[1]} [${gmail[3]}](https://mail.google.com/mail/u/0/#all/${gmail[2]})`;
			return line
				.split(/(`[^`]*`|\]\([^)]*\)|https:\/\/[^\s<>]+|\]\[[^\]]*\])/g)
				.map((part) => {
					if (/^(?:`|\]\(|https:\/\/|\]\[)/.test(part)) return part;
					return plainWorkText(part).replace(/\b\d{4}-\d{2}-\d{2}\b/g, (date) =>
						workDate(date),
					);
				})
				.join("");
		})
		.join("\n");
}

export function workReminders(
	metadata: Record<string, unknown> | null,
	description: string,
): string[] {
	const stored = metadata?.reminders;
	const reminders = Array.isArray(stored)
		? stored.flatMap((entry) => {
				const at =
					typeof entry === "string"
						? entry
						: entry && typeof entry === "object" && "at" in entry
							? entry.at
							: null;
				return typeof at === "string"
					? [`${OS_COPY.work.reminder} ${workDate(at, at.includes("T"))}`]
					: [];
			})
		: [];
	if (reminders.length) return reminders;
	return [
		...description.matchAll(
			/\b(?:follow-up|reminder)\s*:?[ \t]*(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?Z?)?)?)/gi,
		),
	].map(
		(match) =>
			`${OS_COPY.work.reminder} ${workDate(match[1]!, match[1]!.includes("T"))}`,
	);
}

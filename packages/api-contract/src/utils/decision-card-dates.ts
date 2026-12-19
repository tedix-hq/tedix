import { calendarDay } from "./card-schedule";
import type { CardCopy } from "./decision-card-copy-types";

const relativeDatePattern =
	/\b(?:today|tomorrow|yesterday|in \d+ days?|\d+ days? ago)\b/gi;

const isoCardDateFormats = new Map<string, Intl.DateTimeFormat>();

function isoCardDateFormat(
	locale: string,
	timeZone: string | undefined,
	instant: boolean,
): Intl.DateTimeFormat {
	const zone = instant ? timeZone : "UTC";
	const key = `${locale}|${zone ?? ""}|${instant ? 1 : 0}`;
	let format = isoCardDateFormats.get(key);
	if (!format) {
		format = new Intl.DateTimeFormat(locale, {
			month: "short",
			day: "numeric",
			year: "numeric",
			timeZone: zone,
			...(instant ? ({ hour: "numeric", minute: "2-digit" } as const) : {}),
		});
		isoCardDateFormats.set(key, format);
	}
	return format;
}

/** Date-only deadlines keep their calendar day; zoned instants keep their time. */
export function formatIsoCardDates(
	text: string,
	options: { locale?: string; timeZone?: string } = {},
): string {
	return text.replace(
		/(?<![\w/-])\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?(?![\w/-])/g,
		(value) => {
			const day = value.slice(0, 10);
			const calendar = new Date(`${day}T00:00:00Z`);
			if (
				!Number.isFinite(calendar.getTime()) ||
				calendar.toISOString().slice(0, 10) !== day
			)
				return value;
			const instant = value.length > 10;
			if (
				instant &&
				!/T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
			)
				return value;
			const date = instant ? new Date(value) : calendar;
			if (!Number.isFinite(date.getTime())) return value;
			return isoCardDateFormat(
				options.locale ?? "en-US",
				options.timeZone,
				instant,
			).format(date);
		},
	);
}

export function hasRelativeCardDates(text: string): boolean {
	return new RegExp(relativeDatePattern.source, "i").test(text);
}

/** Legacy relative copy needs both a writing date and a matching stored date. Otherwise omit the sentence. */
export function renderCardDateText(
	text: string,
	options: {
		generatedAt?: string;
		dates?: readonly string[];
		now?: Date;
		timeZone?: string;
	} = {},
): string {
	if (!hasRelativeCardDates(text)) return text;
	const dayNumber = (value: string) => {
		const date = new Date(value);
		if (!Number.isFinite(date.getTime())) return NaN;
		return (
			Date.parse(
				/^\d{4}-\d{2}-\d{2}$/.test(value)
					? value
					: calendarDay(date, options.timeZone),
			) / 86_400_000
		);
	};
	const written = dayNumber(options.generatedAt ?? "");
	const today = dayNumber((options.now ?? new Date()).toISOString());
	const dates = new Set(
		(options.dates ?? []).map(dayNumber).filter(Number.isFinite),
	);
	return (text.match(/[^.!?]+[.!?]*/g) ?? [])
		.flatMap((sentence) => {
			let unbound = false;
			const rendered = sentence.replace(relativeDatePattern, (phrase) => {
				const lower = phrase.toLowerCase();
				const offset =
					lower === "today"
						? 0
						: lower === "tomorrow"
							? 1
							: lower === "yesterday"
								? -1
								: Number(lower.match(/\d+/)?.[0]) *
									(lower.endsWith("ago") ? -1 : 1);
				const target = written + offset;
				if (!dates.has(target)) {
					unbound = true;
					return "";
				}
				const days = target - today;
				return days === 0
					? "today"
					: days === 1
						? "tomorrow"
						: days === -1
							? "yesterday"
							: days > 0
								? `in ${days} days`
								: `${-days} days ago`;
			});
			return unbound ? [] : [rendered.trim()];
		})
		.join(" ");
}

export function renderDecisionCardDates<T extends CardCopy>(
	copy: T,
	dates: readonly string[] = [],
	now = new Date(),
	timeZone?: string,
): T {
	const render = (text: string) =>
		formatIsoCardDates(
			renderCardDateText(text, {
				generatedAt: copy.generatedAt,
				dates,
				now,
				timeZone,
			}),
			{ timeZone },
		);
	return {
		...copy,
		title: render(copy.title) || "Review this request?",
		body: render(copy.body) || "Review the source before deciding.",
		recommendation:
			render(copy.recommendation) || "Check the source in Details.",
		...(copy.context
			? { context: render(copy.context) || "Open Details for the source." }
			: {}),
		...(copy.stakes ? { stakes: render(copy.stakes) } : {}),
		...(copy.story ? { story: render(copy.story) } : {}),
		...(copy.whyMe ? { whyMe: render(copy.whyMe) } : {}),
		...(copy.actionLabels
			? {
					actionLabels: Object.fromEntries(
						Object.entries(copy.actionLabels).flatMap(([id, label]) => {
							const value = render(label);
							return value ? [[id, value]] : [];
						}),
					),
				}
			: {}),
	};
}

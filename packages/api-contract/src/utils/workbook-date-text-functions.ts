import {
	dateSerial,
	WORKBOOK_CALENDAR_FUNCTIONS,
} from "./workbook-calendar-functions";
import { spreadsheetDate, spreadsheetSerial } from "./workbook-number-format";

export function datedif([start, end, rawUnit]: unknown[]): number | Error {
	const startSerial = dateSerial(start),
		endSerial = dateSerial(end);
	if (!Number.isFinite(startSerial) || !Number.isFinite(endSerial))
		return new Error("#VALUE!");
	if (startSerial > endSerial) return new Error("#NUM!");
	const a = spreadsheetDate(startSerial),
		b = spreadsheetDate(endSerial);
	const years = b.getUTCFullYear() - a.getUTCFullYear();
	const months =
		years * 12 +
		b.getUTCMonth() -
		a.getUTCMonth() -
		(b.getUTCDate() < a.getUTCDate() ? 1 : 0);
	switch (String(rawUnit).toUpperCase()) {
		case "D":
			return Math.floor(endSerial) - Math.floor(startSerial);
		case "M":
			return months;
		case "Y":
			return (
				years -
				(b.getUTCMonth() < a.getUTCMonth() ||
				(b.getUTCMonth() === a.getUTCMonth() && b.getUTCDate() < a.getUTCDate())
					? 1
					: 0)
			);
		case "YM":
			return months % 12;
		case "YD": {
			let anniversary = new Date(
				Date.UTC(b.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate()),
			);
			if (anniversary > b)
				anniversary = new Date(
					Date.UTC(b.getUTCFullYear() - 1, a.getUTCMonth(), a.getUTCDate()),
				);
			return Math.round((b.getTime() - anniversary.getTime()) / 86400000);
		}
		case "MD":
			return b.getUTCDate() >= a.getUTCDate()
				? b.getUTCDate() - a.getUTCDate()
				: new Date(
						Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), 0),
					).getUTCDate() -
						a.getUTCDate() +
						b.getUTCDate();
		default:
			return new Error("#NUM!");
	}
}
const DATE_TEXT_TOKEN =
	/"([^"]*)"|\\(.)|AM\/PM|y+|mmmm|mmm|mm|m|dddd|ddd|dd|d|hh|h|ss|s/gi;

export const TEXT_FORMULA = /^\s*TEXT\s*\(/i;

function dateTextFields(pattern: string): string {
	return pattern.replace(/"[^"]*"|\\./g, " ");
}

export function unsupportedDateTextFormat(pattern: string): boolean {
	const fields = dateTextFields(pattern);
	if (!/[ymdhs]/i.test(fields)) return false;
	return (
		/["\\;[\]_*\d#?%@]|y{5}|m{5}|d{5}|h{3}|s{3}/i.test(fields) ||
		/[a-z]/i.test(fields.replace(DATE_TEXT_TOKEN, ""))
	);
}

export function text([rawValue, rawPattern]: unknown[]): string | Error {
	const pattern = String(rawPattern),
		fields = dateTextFields(pattern),
		isDate = /[ymdhs]/i.test(fields),
		value = isDate ? dateSerial(rawValue) : Number(rawValue);
	if (!Number.isFinite(value)) return new Error("#VALUE!");
	if (isDate) {
		if (unsupportedDateTextFormat(pattern)) return new Error("#VALUE!");
		const date = spreadsheetDate(value);
		const twelveHour = /am\/pm/i.test(fields);
		let previous = "";
		return pattern.replace(
			DATE_TEXT_TOKEN,
			(
				token,
				quoted: string | undefined,
				escaped: string | undefined,
				offset: number,
			) => {
				const literal = quoted ?? escaped;
				if (literal !== undefined) return literal;
				const t = token.toLowerCase();
				const minute =
					t[0] === "m" &&
					(previous === "h" ||
						/^\s*:\s*s/i.test(pattern.slice(offset + token.length)));
				previous = t[0]!;
				if (t === "am/pm") return date.getUTCHours() < 12 ? "AM" : "PM";
				if (t[0] === "y") {
					const year = String(date.getUTCFullYear()).padStart(4, "0");
					return t.length <= 2 ? year.slice(-2) : year;
				}
				if (t === "mmmm" || t === "mmm")
					return Number.isFinite(date.getTime())
						? new Intl.DateTimeFormat("en", {
								month: t === "mmmm" ? "long" : "short",
								timeZone: "UTC",
							}).format(date)
						: "—";
				if (t === "dddd" || t === "ddd")
					return Number.isFinite(date.getTime())
						? new Intl.DateTimeFormat("en", {
								weekday: t === "dddd" ? "long" : "short",
								timeZone: "UTC",
							}).format(date)
						: "—";
				const n =
					t[0] === "d"
						? date.getUTCDate()
						: t[0] === "m"
							? minute
								? date.getUTCMinutes()
								: date.getUTCMonth() + 1
							: t[0] === "s"
								? date.getUTCSeconds()
								: twelveHour
									? date.getUTCHours() % 12 || 12
									: date.getUTCHours();
				return String(n).padStart(token.length, "0");
			},
		);
	}
	const section =
		pattern.split(";")[value < 0 ? 1 : 0] ?? pattern.split(";")[0]!;
	const numberPattern = /[#0,]+(?:\.[#0]+)?(?:E[+-]0+)?/i.exec(section);
	if (!numberPattern) return section.replace(/"/g, "");
	const digits = numberPattern[0].split(".")[1]?.replace(/E.*$/i, "") ?? "";
	const scaled = /%/.test(section) ? value * 100 : value;
	const magnitude =
		value < 0 && pattern.includes(";") ? Math.abs(scaled) : scaled;
	const formatted = /E[+-]/i.test(numberPattern[0])
		? magnitude.toExponential(digits.length).toUpperCase()
		: Number.isFinite(magnitude)
			? new Intl.NumberFormat("en-US", {
					useGrouping: numberPattern[0].includes(","),
					minimumFractionDigits: digits.replace(/#/g, "").length,
					maximumFractionDigits: digits.length,
				}).format(magnitude)
			: "—";
	return section.replace(numberPattern[0], formatted).replace(/"/g, "");
}

export const WORKBOOK_DATE_FUNCTIONS: Record<
	string,
	(args: unknown[]) => unknown
> = {
	...WORKBOOK_CALENDAR_FUNCTIONS,
	DATE: ([y, m, d]) => {
		let year = Number(y);
		const month = Number(m);
		const day = Number(d);
		if (
			!Number.isFinite(year) ||
			!Number.isFinite(month) ||
			!Number.isFinite(day)
		)
			return new Error("#VALUE!");
		if (year >= 0 && year < 1900) year += 1900;
		return spreadsheetSerial(new Date(Date.UTC(year, month - 1, day)));
	},
	EDATE: ([start, months]) => {
		const serial = dateSerial(start);
		const offset = Math.trunc(Number(months));
		if (!Number.isFinite(serial) || !Number.isFinite(offset))
			return new Error("#VALUE!");
		const date = spreadsheetDate(serial);
		const year = date.getUTCFullYear();
		const month = date.getUTCMonth() + offset;
		const day = Math.min(
			date.getUTCDate(),
			new Date(Date.UTC(year, month + 1, 0)).getUTCDate(),
		);
		return spreadsheetSerial(
			new Date(
				Date.UTC(
					year,
					month,
					day,
					date.getUTCHours(),
					date.getUTCMinutes(),
					date.getUTCSeconds(),
					date.getUTCMilliseconds(),
				),
			),
		);
	},
	TODAY: () => {
		const now = new Date();
		return spreadsheetSerial(
			new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())),
		);
	},
	NOW: () => {
		const now = new Date();
		return spreadsheetSerial(
			new Date(now.getTime() - now.getTimezoneOffset() * 60000),
		);
	},
};

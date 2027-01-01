import type {
	OsWorkbookCell,
	OsWorkbookCellFormat,
} from "@tedix/api-contract/schemas/os-output-workbook";

export interface WorkbookNumberContext {
	locale?: string;
	currency?: string;
}

// Excel's fictitious 1900-02-29 occupies serial 60; all later dates retain it.
export function spreadsheetDate(serial: number): Date {
	return new Date(
		Date.UTC(1899, 11, 31) + (serial - (serial >= 60 ? 1 : 0)) * 86400000,
	);
}

export function spreadsheetSerial(date: Date): number {
	const days = (date.getTime() - Date.UTC(1899, 11, 31)) / 86400000;
	return days + (days >= 60 ? 1 : 0);
}

/** Date formatting opts an ISO date literal into the Excel 1900 date system. */
export function workbookDateInputSerial(
	input: string,
	format?: OsWorkbookCellFormat,
): number | undefined {
	if (format?.numberFormat !== "date") return undefined;
	const iso = input.trim();
	if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso < "1900-01-01") return undefined;
	const date = new Date(`${iso}T00:00:00Z`);
	if (
		!Number.isFinite(date.getTime()) ||
		date.toISOString().slice(0, 10) !== iso
	)
		return undefined;
	return spreadsheetSerial(date);
}

/** Bare hours and minutes in Automatic or Duration format are elapsed time. */
export function workbookDurationInputSerial(
	input: string,
	format?: OsWorkbookCellFormat,
): number | undefined {
	const kind = format?.numberFormat ?? "automatic";
	if (kind !== "automatic" && kind !== "duration") return undefined;
	const match = /^(\d{1,9}):([0-5]\d)$/.exec(input.trim());
	if (!match) return undefined;
	return (Number(match[1]) * 60 + Number(match[2])) / 1440;
}

export function formatWorkbookDuration(value: number): string {
	const minutes = Math.round(Math.abs(value) * 1440);
	if (!Number.isSafeInteger(minutes)) return "#NUM!";
	const sign = value < 0 && minutes > 0 ? "-" : "";
	return `${sign}${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

export function workbookCurrency(context: WorkbookNumberContext): string {
	if (context.currency) return context.currency;
	const locale = new Intl.Locale(
		context.locale ?? new Intl.NumberFormat().resolvedOptions().locale,
	);
	const region = locale.maximize().region ?? "";
	if (
		[
			"AT",
			"BE",
			"CY",
			"DE",
			"EE",
			"ES",
			"FI",
			"FR",
			"GR",
			"HR",
			"IE",
			"IT",
			"LT",
			"LU",
			"LV",
			"MT",
			"NL",
			"PT",
			"SI",
			"SK",
		].includes(region)
	)
		return "EUR";
	const currencies: Record<string, string> = {
		US: "USD",
		GB: "GBP",
		CA: "CAD",
		AU: "AUD",
		NZ: "NZD",
		CH: "CHF",
		JP: "JPY",
		CN: "CNY",
		IN: "INR",
		BR: "BRL",
		MX: "MXN",
		CO: "COP",
		AR: "ARS",
		CL: "CLP",
		PE: "PEN",
		SE: "SEK",
		NO: "NOK",
		DK: "DKK",
		PL: "PLN",
		CZ: "CZK",
		HU: "HUF",
		RO: "RON",
		TR: "TRY",
		ZA: "ZAR",
		KR: "KRW",
		SG: "SGD",
		HK: "HKD",
		TW: "TWD",
		TH: "THB",
		ID: "IDR",
		MY: "MYR",
		PH: "PHP",
		VN: "VND",
		IL: "ILS",
		AE: "AED",
		SA: "SAR",
		EG: "EGP",
		NG: "NGN",
		UA: "UAH",
		IS: "ISK",
	};
	return currencies[region] ?? "XXX";
}

export function workbookDecimals(
	format: OsWorkbookCellFormat,
	context: WorkbookNumberContext = {},
): number {
	if (format.decimals !== undefined) return format.decimals;
	if (format.numberFormat === "integer") return 0;
	if (format.numberFormat === "scientific") return 4;
	if (format.numberFormat === "currency")
		return (
			new Intl.NumberFormat(context.locale, {
				style: "currency",
				currency: format.currency ?? workbookCurrency(context),
			}).resolvedOptions().maximumFractionDigits ?? 2
		);
	return 2;
}

/** Suppress a noisy floating-point tail in computed text, preserving the value. */
export function formatComputedWorkbookNumber(value: number): string {
	if (!Number.isInteger(value)) {
		const rounded = Number(value.toPrecision(15));
		if (Math.abs(value - rounded) <= Math.abs(value) * (2 * Number.EPSILON))
			return String(rounded);
	}
	return String(value);
}

/**
 * The number format a cell shows with: its own, else the one its calculated
 * result brought along.
 */
export function shownNumberFormat(
	cell: OsWorkbookCell | null | undefined,
	durationInput = workbookDurationInputSerial,
): NonNullable<OsWorkbookCellFormat["numberFormat"]> {
	const format = cell?.format?.numberFormat ?? "automatic";
	if (format !== "automatic" || !cell) return format;
	if (cell.input.startsWith("=")) return cell.valueFormat ?? format;
	return typeof cell.value === "number" &&
		durationInput(cell.input, cell.format) !== undefined
		? "duration"
		: format;
}

export function formatWorkbookNumber(
	cell: OsWorkbookCell | null,
	context: WorkbookNumberContext = {},
	isPivot = false,
): string {
	const value = cell?.value ?? null;
	if (value === null) return "";
	const format = shownNumberFormat(cell);
	if (format === "text")
		return cell?.input.startsWith("=")
			? String(value)
			: (cell?.input ?? String(value));
	if (typeof value !== "number") return String(value);
	if (format === "duration") return formatWorkbookDuration(value);
	const decimals =
		cell?.format?.decimals ??
		(format === "number" || format === "percent" ? 2 : undefined);
	const digits =
		decimals === undefined
			? {}
			: { minimumFractionDigits: decimals, maximumFractionDigits: decimals };
	if (format === "date" || format === "time" || format === "datetime") {
		const date = spreadsheetDate(value);
		if (Number.isNaN(date.getTime())) return "#NUM!";
		return new Intl.DateTimeFormat(context.locale, {
			timeZone: "UTC",
			...(format !== "time"
				? ({ year: "numeric", month: "numeric", day: "numeric" } as const)
				: {}),
			...(format !== "date"
				? ({ hour: "numeric", minute: "2-digit", second: "2-digit" } as const)
				: {}),
		}).format(date);
	}
	if (format === "scientific") return value.toExponential(decimals ?? 4);
	if (format === "automatic" && decimals === undefined) {
		return isPivot || cell?.input.startsWith("=")
			? formatComputedWorkbookNumber(value)
			: String(value);
	}
	return new Intl.NumberFormat(context.locale, {
		...(format === "currency"
			? ({
					style: "currency",
					currency: cell?.format?.currency ?? workbookCurrency(context),
				} as const)
			: {}),
		...(format === "percent"
			? ({ style: "percent", maximumFractionDigits: 2 } as const)
			: {}),
		...digits,
		...(format === "integer"
			? { minimumFractionDigits: 0, maximumFractionDigits: 0 }
			: {}),
	}).format(value);
}

function localizedNumberPattern(
	parts: Intl.NumberFormatPart[],
	pattern: string,
): string {
	let number = false;
	return parts
		.map((part) => {
			if (["integer", "group", "decimal", "fraction"].includes(part.type)) {
				if (number) return "";
				number = true;
				return pattern;
			}
			return part.type === "percentSign"
				? "%"
				: `"${part.value.replaceAll('"', "")}"`;
		})
		.join("");
}

export function workbookExcelNumberFormat(
	format: OsWorkbookCellFormat,
	context: WorkbookNumberContext = {},
): string {
	const decimals = workbookDecimals(format, context);
	const fraction = decimals ? `.${"0".repeat(decimals)}` : "";
	const timeFormat = new Intl.DateTimeFormat(context.locale, {
		hour: "numeric",
	}).resolvedOptions().hour12
		? "h:mm:ss AM/PM"
		: "hh:mm:ss";
	switch (format.numberFormat) {
		case "text":
			return "@";
		case "date": {
			const parts = new Intl.DateTimeFormat(context.locale, {
				year: "numeric",
				month: "2-digit",
				day: "2-digit",
				timeZone: "UTC",
			}).formatToParts(new Date(Date.UTC(2001, 10, 22)));
			return parts
				.map((p) =>
					p.type === "year"
						? "yyyy"
						: p.type === "month"
							? "mm"
							: p.type === "day"
								? "dd"
								: `"${p.value.replaceAll('"', "")}"`,
				)
				.join("");
		}
		case "time":
			return timeFormat;
		case "duration":
			return "[h]:mm";
		case "datetime":
			return `${workbookExcelNumberFormat({ numberFormat: "date" }, context)} ${timeFormat}`;
		case "currency": {
			const currency = format.currency ?? workbookCurrency(context);
			const parts = new Intl.NumberFormat(context.locale, {
				style: "currency",
				currency,
			}).formatToParts(0);
			return localizedNumberPattern(parts, `#,##0${fraction}`);
		}
		case "percent":
			return localizedNumberPattern(
				new Intl.NumberFormat(context.locale, {
					style: "percent",
				}).formatToParts(0),
				`0${fraction}`,
			);
		case "scientific":
			return `0${fraction}E+00`;
		case "integer":
			return "#,##0";
		case "number":
			return `#,##0${fraction}`;
		default:
			return format.decimals === undefined ? "General" : `0${fraction}`;
	}
}

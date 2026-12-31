import type { OsWorkbookCellFormat } from "@tedix/api-contract/schemas/os-output-workbook";
import {
	workbookCurrency,
	workbookDateInputSerial,
	type WorkbookNumberContext,
} from "@tedix/api-contract/utils/workbook-number-format";

export const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
	$: "USD",
	"€": "EUR",
	"£": "GBP",
	"¥": "JPY",
	"₹": "INR",
	"₩": "KRW",
};

const SIGN = String.raw`[$€£¥₹₩]|EUR|USD|GBP|CHF`;
const AMOUNT = new RegExp(
	String.raw`^([+-]?)\s*(${SIGN})?\s*([+-]?)\s*(\d[\d.,'’ ]*)(?<![ .,'’])\s*(${SIGN})?$`,
	"i",
);

interface TypedAmount {
	value: number;
	/** Digits after the decimal separator, as written. */
	decimals: number;
	/** ISO code, when the amount was written with a currency. */
	currency?: string;
}

function currencyOf(sign: string, context: WorkbookNumberContext): string {
	const code = CURRENCY_SYMBOLS[sign];
	if (!code) return sign.toUpperCase();
	// "$" is the reader's own dollar where they have one, such as in Canada.
	const own = workbookCurrency(context);
	const symbol = new Intl.NumberFormat(context.locale, {
		style: "currency",
		currency: own,
		currencyDisplay: "narrowSymbol",
	})
		.formatToParts(0)
		.find((part) => part.type === "currency")?.value;
	return symbol === sign ? own : code;
}

/**
 * Read an amount the way a person writes it: €2,400, 1.200,00 €, 350,50.
 * Null for a plain number, which needs no reading, and for anything that is
 * not clearly one amount.
 */
export function typedAmount(
	text: string,
	context: WorkbookNumberContext = {},
): TypedAmount | null {
	// A no-break space between digits can only group them.
	const input = text.trim().replace(/(?<=\d)[\u00a0\u202f](?=\d)/g, "’");
	if (input.length > 40 || Number.isFinite(Number(input))) return null;
	const match = AMOUNT.exec(input);
	if (!match) return null;
	const [, outer, before, inner, body = "", after] = match;
	if ((before && after) || (outer && inner)) return null;
	const sign = before ?? after;
	const decimalComma = () =>
		new Intl.NumberFormat(context.locale)
			.formatToParts(1.5)
			.some((part) => part.type === "decimal" && part.value === ",");

	let digits: string;
	if (/^\d+(?:\.\d+)?$/.test(body))
		digits =
			sign && /^\d{1,3}\.\d{3}$/.test(body) ? body.replace(".", "") : body;
	else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(body))
		// One group, such as 2,400, is 2.4 where the comma is the decimal mark.
		digits =
			!sign && /^\d+,\d{3}$/.test(body) && decimalComma()
				? body.replace(",", ".")
				: body.replaceAll(",", "");
	else if (
		/^\d{1,3}(?:\.\d{3})+,\d+$/.test(body) ||
		/^\d{1,3}(?:\.\d{3}){2,}$/.test(body)
	)
		digits = body.replaceAll(".", "").replace(",", ".");
	else if (/^\d+,\d+$/.test(body)) {
		if (!sign && !/,\d{2}$/.test(body) && !decimalComma()) return null;
		digits = body.replace(",", ".");
	} else if (
		/^\d{1,3}(?:['’]\d{3})+(?:[.,]\d+)?$/.test(body) ||
		(sign && /^\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/.test(body))
	)
		digits = body.replace(/['’ ]/g, "").replace(",", ".");
	else return null;

	const value = Number(digits) * ((outer || inner) === "-" ? -1 : 1);
	return {
		value,
		decimals: digits.split(".")[1]?.length ?? 0,
		...(sign ? { currency: currencyOf(sign, context) } : {}),
	};
}

/** What a cell keeps when a person types or pastes `input` into it. */
export function typedCell(
	input: string,
	format: OsWorkbookCellFormat | undefined,
	context: WorkbookNumberContext = {},
): { input: string; format?: OsWorkbookCellFormat } {
	const current = format?.numberFormat ?? "automatic";
	const kept = { input, ...(format ? { format } : {}) };
	const date =
		(current === "automatic" || current === "date") &&
		/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(input.trim());
	if (
		date &&
		/^de(?:-|$)/i.test(
			context.locale ?? new Intl.DateTimeFormat().resolvedOptions().locale,
		)
	) {
		const [, day, month, year] = date;
		const iso = `${year}-${month!.padStart(2, "0")}-${day!.padStart(2, "0")}`;
		const dateFormat = { ...format, numberFormat: "date" } as const;
		return workbookDateInputSerial(iso, dateFormat) === undefined
			? kept
			: { input: iso, format: dateFormat };
	}
	if (["text", "date", "time", "datetime"].includes(current)) return kept;
	const amount = typedAmount(input, context);
	if (!amount) return kept;
	const value = String(amount.value);
	if (amount.currency) {
		const { decimals, ...rest } = format ?? {};
		return {
			input: value,
			format: {
				...rest,
				...(current === "currency" && decimals !== undefined
					? { decimals }
					: {}),
				numberFormat: "currency",
				currency: amount.currency,
			},
		};
	}
	return {
		input: value,
		format:
			current === "automatic"
				? { ...format, numberFormat: "number", decimals: amount.decimals }
				: format!,
	};
}

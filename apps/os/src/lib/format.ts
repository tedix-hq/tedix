/** Shared text/number formatting for the Tedix OS surfaces. */
import { useSyncExternalStore } from "react";
import { STORAGE_GB_BYTES } from "@tedix/api-contract/utils/billing-meters";
import { formatIsoCardDates } from "@tedix/api-contract/utils/decision-card-dates";
import type { DecisionCardPresentation } from "@tedix/api-contract/schemas/decision-card-presentation";
import { resolveOsLocale, setOsLocale } from "@/shared/os-locale";

/**
 * The operator's stored locale/timezone. Without a saved locale, use the
 * browser's German locale when applicable and US English otherwise.
 *
 * Pure formatters read the shared snapshot; React render paths subscribe with
 * `useOsFormattingPreferences` so preferences arriving after first paint also
 * update mounted timestamps, including memoized rows.
 */
const browserLanguage = globalThis.navigator?.language;
export const defaultOsLocale = resolveOsLocale(null, browserLanguage);
let resolvedLocale: string = defaultOsLocale;
setOsLocale(resolvedLocale);
let preferredLocale: string | undefined;
let resolvedTimeZone: string | undefined;
let formattingPreferences: Readonly<{
	locale: string | null;
	timezone: string | null;
}> = { locale: null, timezone: null };
const formattingListeners = new Set<() => void>();

function readFormattingPreferences() {
	return formattingPreferences;
}

function subscribeFormattingPreferences(listener: () => void) {
	formattingListeners.add(listener);
	return () => {
		formattingListeners.delete(listener);
	};
}

/** Subscribe in the component that renders a preference-dependent value. */
export function useOsFormattingPreferences() {
	return useSyncExternalStore(
		subscribeFormattingPreferences,
		readFormattingPreferences,
		readFormattingPreferences,
	);
}

export function setOsFormattingPreferences({
	locale,
	timezone,
}: {
	locale: string | null;
	timezone: string | null;
}): void {
	if (locale !== null) {
		try {
			Intl.getCanonicalLocales(locale);
		} catch {
			locale = null;
		}
	}
	if (timezone !== null) {
		try {
			new Intl.DateTimeFormat("en-US", { timeZone: timezone });
		} catch {
			timezone = null;
		}
	}

	if (
		formattingPreferences.locale === locale &&
		formattingPreferences.timezone === timezone
	)
		return;
	formattingPreferences = { locale, timezone };
	resolvedLocale = resolveOsLocale(locale, browserLanguage);
	preferredLocale = locale ?? undefined;
	resolvedTimeZone = timezone ?? undefined;
	setOsLocale(resolvedLocale);
	formattingListeners.forEach((listener) => listener());
}

export function osSpreadsheetLocale(): string | undefined {
	return preferredLocale;
}

/** The locale every OS formatter uses. */
export function osLocale(): string {
	return resolvedLocale;
}

/** The time zone every OS instant formatter uses; undefined follows the browser. */
export function osTimeZone(): string | undefined {
	return resolvedTimeZone;
}

/** Format stored ISO dates in card prose using the operator's preferences. */
export function formatCardTextDates(text: string): string {
	return formatIsoCardDates(text, {
		locale: osLocale(),
		timeZone: osTimeZone(),
	});
}

export function formatCardPresentationDates(
	copy: DecisionCardPresentation,
): DecisionCardPresentation {
	return {
		...copy,
		title: formatCardTextDates(copy.title),
		body: formatCardTextDates(copy.body),
		recommendation: formatCardTextDates(copy.recommendation),
		...(copy.version === 2
			? {
					...(copy.context
						? { context: formatCardTextDates(copy.context) }
						: {}),
					...(copy.stakes ? { stakes: formatCardTextDates(copy.stakes) } : {}),
					...(copy.actionLabels
						? {
								actionLabels: Object.fromEntries(
									Object.entries(copy.actionLabels).map(([id, label]) => [
										id,
										formatCardTextDates(label),
									]),
								),
							}
						: {}),
				}
			: {}),
	};
}

/** Kept self-contained so the sandbox SDK can use the same formatters. */
export function createNumberFormatters(locale: () => string) {
	const cache = new Map<string, Intl.NumberFormat>();
	const number = (
		value: number | null | undefined,
		options?: Intl.NumberFormatOptions,
		language = locale(),
	): string => {
		if (value == null || !Number.isFinite(value)) return "—";
		// The first Intl formatter takes about 30 ms, and a page's first number
		// is mostly a small count that reads the same in these languages.
		if (
			!options &&
			Number.isInteger(value) &&
			value >= 0 &&
			value < 1000 &&
			/^(?:de|en|es|fr)\b/.test(language)
		)
			return String(value);
		const key = JSON.stringify([language, options]);
		let formatter = cache.get(key);
		if (!formatter) {
			formatter = new Intl.NumberFormat(language, options);
			cache.set(key, formatter);
		}
		return formatter.format(value);
	};
	const count = (value: number | null | undefined) => number(value);
	const compact = (value: number | null | undefined) =>
		number(value, { notation: "compact", maximumFractionDigits: 1 });
	const currency = (
		value: number | null | undefined,
		code: string,
		options?: Intl.NumberFormatOptions,
	) => number(value, { style: "currency", currency: code, ...options });
	const usd = (value: number | null | undefined): string => {
		if (value != null && value > 0 && value < 0.0001) return `<${usd(0.0001)}`;
		const digits = value && Math.abs(value) < 0.01 ? 4 : 2;
		return currency(value, "USD", {
			minimumFractionDigits: digits,
			maximumFractionDigits: digits,
		});
	};
	const percent = (
		value: number | null | undefined,
		maximumFractionDigits = 1,
	) => number(value, { style: "percent", maximumFractionDigits });
	const percentPoints = (
		value: number | null | undefined,
		maximumFractionDigits = 1,
	) => percent(value == null ? value : value / 100, maximumFractionDigits);
	const tokens = (value: number | null | undefined) =>
		value == null
			? "—"
			: `${compact(value)} ${value === 1 ? "token" : "tokens"}`;
	const credits = (value: number | null | undefined) => {
		if (value == null) return "—";
		const whole = Math.round(value);
		return `${count(whole)} ${whole === 1 ? "credit" : "credits"}`;
	};
	const bytes = (value: number | null | undefined) => {
		if (value == null || !Number.isFinite(value)) return "—";
		const units = ["B", "KB", "MB", "GB", "TB"] as const;
		const magnitude = Math.abs(value);
		const index =
			magnitude < 1024
				? 0
				: Math.min(
						units.length - 1,
						Math.floor(Math.log(magnitude) / Math.log(1024)),
					);
		const amount = number(value / 1024 ** index, {
			maximumFractionDigits: index === 0 ? 0 : 1,
		});
		return `${amount} ${units[index]}`;
	};
	return {
		number,
		count,
		compact,
		currency,
		usd,
		percent,
		percentPoints,
		tokens,
		credits,
		bytes,
	};
}

export const {
	number: formatNumber,
	count: formatCount,
	compact: formatCompact,
	currency: formatCurrency,
	usd: formatUsd,
	percent: formatPercent,
	percentPoints: formatPercentPoints,
	tokens: formatTokens,
	credits: formatCredits,
	bytes: formatBytes,
} = createNumberFormatters(osLocale);

export function formatBillingStorage(bytes: number): string {
	return formatNumber(bytes / STORAGE_GB_BYTES, {
		style: "unit",
		unit: "gigabyte",
		maximumFractionDigits: 1,
	});
}

export function formatCurrencyMinorUnits(
	amount: number,
	currency: string,
): string {
	const options = {
		style: "currency",
		currency,
		currencyDisplay: "narrowSymbol",
	} as const;
	const digits =
		new Intl.NumberFormat(osLocale(), options).resolvedOptions()
			.maximumFractionDigits ?? 2;
	return formatNumber(amount / 10 ** digits, options);
}

export function formatUsdMicros(value: number | null | undefined): string {
	return formatUsd(value == null ? value : value / 1_000_000);
}

export function formatLanguageName(
	code: string,
	language = osLocale(),
): string {
	try {
		return (
			new Intl.DisplayNames(language, {
				type: "language",
				languageDisplay: "standard",
			}).of(code) ?? code
		);
	} catch {
		return code;
	}
}

export function formatNameList(names: readonly string[]): string {
	return new Intl.ListFormat(osLocale(), { type: "conjunction" }).format(names);
}

/** "requires_approval" → "requires approval" (inline metadata casing). */
export function humanize(value: string): string {
	return value.replaceAll("_", " ");
}

/**
 * Sentence-case for status chips — the one chip casing across surfaces:
 * "requires_approval" → "Requires approval".
 */
export function sentenceCase(value: string): string {
	const spaced = humanize(value);
	return spaced.length === 0
		? spaced
		: spaced[0]!.toUpperCase() + spaced.slice(1);
}

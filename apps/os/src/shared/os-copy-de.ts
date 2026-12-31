import { readOsLocale } from "@/shared/os-locale";

/** Translate interface copy at the call site; never look up record content. */
export function germanCopy(english: string, german: string): string {
	return isGermanOsLocale() ? german : english;
}

export function isGermanOsLocale(): boolean {
	const locale = readOsLocale();
	return locale === "de" || locale.startsWith("de-");
}

import { isGermanLocale, readOsLocale } from "@/shared/os-locale";

/** Translate interface copy at the call site; never look up record content. */
export function germanCopy(english: string, german: string): string {
	return isGermanOsLocale() ? german : english;
}

export function isGermanOsLocale(): boolean {
	return isGermanLocale(readOsLocale());
}

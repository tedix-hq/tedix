export const DEFAULT_OS_LOCALE = "en-US";
export const GERMAN_OS_LOCALE = "de-DE";

export function isGermanLocale(value: string): boolean {
	return /^de(?:-|$)/i.test(value);
}

export function resolveOsLocale(
	savedLocale: string | null,
	browserLanguage: string | undefined,
): string {
	if (savedLocale) return savedLocale;
	if (browserLanguage && isGermanLocale(browserLanguage))
		return browserLanguage;
	return DEFAULT_OS_LOCALE;
}

let locale: string = DEFAULT_OS_LOCALE;
const listeners = new Set<() => void>();

export function readOsLocale() {
	return locale;
}

export function setOsLocale(value: string) {
	if (locale === value) return;
	locale = value;
	listeners.forEach((listener) => listener());
}

export function subscribeOsLocale(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

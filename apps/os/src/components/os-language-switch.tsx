import { Button } from "@/components/kumo/button";
import { isGermanOsLocale } from "@/shared/os-copy-de";
import { DEFAULT_OS_LOCALE, GERMAN_OS_LOCALE } from "@/shared/os-locale";

export function OsLanguageSwitch({
	ready,
	onChange,
}: {
	ready: boolean;
	onChange: (locale: string) => void;
}) {
	const locale = isGermanOsLocale() ? DEFAULT_OS_LOCALE : GERMAN_OS_LOCALE;
	return (
		<Button
			aria-disabled={!ready}
			className="min-h-11"
			data-language-switch=""
			lang={locale}
			onClick={() => {
				if (ready) onChange(locale);
			}}
			size="sm"
			variant="ghost"
		>
			{locale === GERMAN_OS_LOCALE ? "Deutsch" : "English"}
		</Button>
	);
}

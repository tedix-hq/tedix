import { Translate } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { isGermanOsLocale } from "@/shared/os-copy-de";
import { DEFAULT_OS_LOCALE, GERMAN_OS_LOCALE } from "@/shared/os-locale";

export function OsLanguageSwitch({
	ready,
	onChange,
	inMenu = false,
}: {
	ready: boolean;
	onChange: (locale: string) => void;
	/** A phone's header keeps its room for the page name. */
	inMenu?: boolean;
}) {
	const locale = isGermanOsLocale() ? DEFAULT_OS_LOCALE : GERMAN_OS_LOCALE;
	const name = locale === GERMAN_OS_LOCALE ? "Deutsch" : "English";
	if (inMenu)
		return (
			<DropdownMenuItem
				disabled={!ready}
				lang={locale}
				onClick={() => onChange(locale)}
			>
				<Translate aria-hidden />
				{name}
			</DropdownMenuItem>
		);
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
			{name}
		</Button>
	);
}

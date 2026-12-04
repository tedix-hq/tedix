import { KumoLocaleProvider } from "@cloudflare/kumo/utils";
import { useLayoutEffect, type PropsWithChildren } from "react";

import { osLocale, useOsFormattingPreferences } from "@/lib/format";

export function OsLocaleProvider({ children }: PropsWithChildren) {
	useOsFormattingPreferences();
	const locale = osLocale();
	useLayoutEffect(() => {
		document.documentElement.lang = locale;
	}, [locale]);
	return <KumoLocaleProvider>{children}</KumoLocaleProvider>;
}

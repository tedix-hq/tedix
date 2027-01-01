import { useEffect } from "react";
import { AwayCoverSection } from "@/components/away-cover-section";
import { PageShell } from "@/components/kumo/page-shell";
import { PersonalPreferences } from "@/components/personal-preferences";
import { SavedSignInsSection } from "@/components/saved-sign-ins-section";
import { desktopShell } from "@/lib/desktop-shell";
import { useOsFormattingPreferences } from "@/lib/format";
import { SETTINGS_PAGES } from "@/lib/os-settings-pages";
import { useOsPreferences } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";

declare const __LOCAL_DEMO_ENABLED__: boolean;

export function useSettingsPreferences() {
	useOsFormattingPreferences();
	const preferences = useOsPreferences();
	const desktop = desktopShell();
	const savedTheme = preferences.query.data?.preferences.theme;
	useEffect(() => {
		if (desktop && savedTheme)
			void desktop.appearance(savedTheme).catch(() => {});
	}, [desktop, savedTheme]);
	const localEvaluation =
		__LOCAL_DEMO_ENABLED__ &&
		resolveOsTenant(window.location.hostname).kind === "local";
	return { preferences, localEvaluation };
}

export function SettingsPreferencesPage() {
	const { preferences, localEvaluation } = useSettingsPreferences();
	const page = SETTINGS_PAGES.preferences;
	return (
		<PageShell
			title={page.label}
			description={page.description}
			announceDescription
		>
			<PersonalPreferences
				key={JSON.stringify(preferences.query.data?.scope)}
				localEvaluation={localEvaluation}
				preferences={preferences}
			/>
			<AwayCoverSection />
			{localEvaluation ? null : <SavedSignInsSection />}
		</PageShell>
	);
}

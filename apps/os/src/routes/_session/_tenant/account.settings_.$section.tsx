import { createFileRoute, redirect } from "@tanstack/react-router";
import { SettingsPage } from "@/components/settings-page";
import { desktopShell } from "@/lib/desktop-shell";
import {
	isDeviceSettingsPage,
	isSettingsPageId,
} from "@/lib/os-settings-pages";

export const Route = createFileRoute(
	"/_session/_tenant/account/settings_/$section",
)({
	beforeLoad: ({ params: { section } }) => {
		if (
			!isSettingsPageId(section) ||
			section === "preferences" ||
			(isDeviceSettingsPage(section) && !desktopShell())
		)
			throw redirect({ to: "/account/settings", replace: true });
		return { section };
	},
	component: SettingsSectionPage,
});

function SettingsSectionPage() {
	const { section } = Route.useRouteContext();
	return <SettingsPage section={section} />;
}

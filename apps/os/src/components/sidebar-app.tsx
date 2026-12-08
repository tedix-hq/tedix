import type { ComputersNavigation } from "@/components/computers-app";
import { ConfiguredApp } from "@/components/configured-app";
import { defaultSidebarApps, type SidebarAppPage } from "@/lib/use-work-apps";

const FAILURE_TITLES: Record<SidebarAppPage, string> = {
	computers: "Computers unavailable",
	usage: "Usage unavailable",
};

/**
 * A sidebar page's content: the app the organization placed on that page
 * with `navigation.sidebar`, or the built-in one.
 */
export function SidebarApp({
	page,
	computers,
}: {
	page: SidebarAppPage;
	computers?: ComputersNavigation;
}) {
	return (
		<ConfiguredApp
			select={(app) => app.manifest.navigation?.sidebar === page}
			fallback={defaultSidebarApps[page]}
			failureTitle={FAILURE_TITLES[page]}
			computers={computers}
		/>
	);
}

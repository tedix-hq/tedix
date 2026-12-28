import type { ComputersSection } from "@tedix/api-contract/schemas/os-session-apps";
import type { OsSidebarPage } from "@tedix/api-contract/schemas/os-gadgets";
import { ConfiguredApp } from "@/components/configured-app";
import { SIDEBAR_PAGES } from "@/lib/sidebar-pages";
import { defaultSidebarApps, useSidebarApp } from "@/lib/use-work-apps";
import type { sidebarAppSearch } from "@/lib/work-route-search";

/** Filters a sidebar page keeps in its address. */
export type SidebarAppSearch = ReturnType<typeof sidebarAppSearch>;

/**
 * A sidebar page: the app the organization placed there with
 * `navigation.sidebar`, or the built-in one. The open section and filters
 * stay in the address.
 */
export function SidebarApp({
	page,
	section,
	search,
	onNavigate,
}: {
	page: OsSidebarPage;
	section?: string;
	search: SidebarAppSearch;
	onNavigate: (
		section: string | undefined,
		search: SidebarAppSearch,
		replace?: boolean,
	) => void;
}) {
	const { app, pending, failed, retry } = useSidebarApp(page);
	const { width, failureTitle } = SIDEBAR_PAGES[page];
	return (
		<ConfiguredApp
			pageWidth={width}
			lookup={{
				installed: app,
				complete: !pending && !failed,
				pending,
				retry,
			}}
			fallback={defaultSidebarApps[page]}
			failureTitle={failureTitle}
			budgets={
				page === "usage"
					? {
							selected: section === "budgets",
							onSelect: (selected, replace) =>
								onNavigate(selected ? "budgets" : undefined, search, replace),
						}
					: undefined
			}
			computers={{
				section: (section ?? "computers") as ComputersSection,
				fullOnly: search.full,
				resourceKey: search.resourceKey,
				onChange: (view) =>
					onNavigate(view.section === "computers" ? undefined : view.section, {
						resourceKey: undefined,
						agent: undefined,
						full: view.fullOnly || undefined,
					}),
			}}
		/>
	);
}

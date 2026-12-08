import {
	matchOsPage,
	osPageParents,
	osPagePath,
	ADMIN_OVERVIEW_LABEL,
	getOsSurface,
	type OsNavigationItem,
	type OsPage,
} from "./os-navigation";
import { OS_COPY } from "@/shared/os-copy";

export type OsShellNavigationItem = OsNavigationItem;

export type OsShellNavigationSection = Readonly<{
	label: string;
	items: readonly OsShellNavigationItem[];
}>;

export const OS_SHELL_PRIMARY_NAVIGATION = [
	getOsSurface("work"),
	getOsSurface("chat"),
	getOsSurface("workspaces"),
	getOsSurface("outputs"),
] as const;

export const OS_SHELL_NAVIGATION_SECTIONS = [
	{
		label: "Team and tools",
		items: [
			getOsSurface("team"),
			getOsSurface("skills"),
			getOsSurface("brain"),
			getOsSurface("gateways"),
			getOsSurface("sites"),
		],
	},
] as const satisfies readonly OsShellNavigationSection[];

export function isOsShellNavigationItemActive(
	item: OsShellNavigationItem,
	pathname: string,
): boolean {
	if (item.id === "workspaces" && pathname.startsWith("/workspace/"))
		return true;
	// The gateway and the apps it is filled from are one surface, so /apps and
	// every app detail route keep this item selected.
	if (
		item.id === "gateways" &&
		(pathname.startsWith("/apps") || pathname.startsWith("/explore/apps"))
	)
		return true;
	if (item.id === "work") {
		return pathname === "/work" || pathname.startsWith("/work/");
	}
	return pathname === item.path || pathname.startsWith(`${item.path}/`);
}

type RouteTitles = Partial<
	Record<"output" | "skill" | "app" | "workspace" | "site", string>
>;
type RouteCrumb = { label: string; href?: string };

export function resolveOsShellRouteContext(
	pathname: string,
	titles: RouteTitles = {},
): {
	section?: string;
	crumbs: RouteCrumb[];
} {
	const match = matchOsPage(pathname);
	if (!match) return { crumbs: [{ label: "OS" }] };
	const chain = osPageParents(match.page);
	// Every settings page reads "Settings › <page>", the same name the
	// Settings menu shows, whether it lives under /account or /admin. The
	// root is a label, not a link: the admin overview is not open to everyone.
	if (match.page.id === "admin")
		return {
			section: OS_COPY.navigation.settings,
			crumbs: [{ label: ADMIN_OVERVIEW_LABEL }],
		};
	if (match.page.settings) {
		const trail = chain.filter(
			(page) =>
				page === match.page || (page.settings && !SETTINGS_ROOTS.has(page.id)),
		);
		return {
			section: OS_COPY.navigation.settings,
			crumbs: toCrumbs(trail, match.params, titles),
		};
	}
	const visible = chain.filter(
		(page) =>
			!page.breadcrumb ||
			(page.breadcrumb === "section" && page === match.page),
	);
	const section = chain.find(
		(page) => page.breadcrumb === "section" && page !== match.page,
	)?.label;
	const crumbs = toCrumbs(visible, match.params, titles);
	return section ? { section, crumbs } : { crumbs };
}

const SETTINGS_ROOTS = new Set(["admin", "account-settings"]);

function toCrumbs(
	pages: readonly OsPage[],
	params: Record<string, string>,
	titles: RouteTitles,
): RouteCrumb[] {
	return pages.map((page, index): RouteCrumb => {
		const label =
			(page.titleKey ? titles[page.titleKey] : undefined) ?? page.label;
		return index === pages.length - 1
			? { label }
			: { label, href: osPagePath(page, params) };
	});
}

import { matchOsPage, osPageParents, osPagePath } from "./os-navigation";
import { isLocalSession } from "./local-inference";
import type { OsPage } from "./os-pages";
import { getOsSurface, type OsSurfaceId } from "./os-surfaces";
import { SETTINGS_PAGES } from "./os-settings-pages";
import { OS_COPY } from "@/shared/os-copy";

/**
 * One sidebar destination. Most are Tedix surfaces; Home, Inbox,
 * Connections and Settings are pages the sidebar names on its own.
 */
export type OsShellNavigationItem = Readonly<{
	id: OsSurfaceId | "home" | "inbox" | "connections" | "settings";
	label: string;
	path: `/${string}`;
}>;

export type OsShellNavigationSection = Readonly<{
	label: string;
	items: readonly OsShellNavigationItem[];
}>;

function surfaceItem(
	id: OsSurfaceId,
	label: () => string = () => getOsSurface(id).label,
): OsShellNavigationItem {
	return {
		id,
		get label() {
			return label();
		},
		path: getOsSurface(id).path,
	};
}

/** Above every group: where you start and what is new. */
export const OS_SHELL_HOME_NAVIGATION = [
	{
		id: "home",
		get label() {
			return OS_COPY.navigation.home;
		},
		path: "/",
	},
	{
		id: "inbox",
		get label() {
			return OS_COPY.navigation.inbox;
		},
		path: "/inbox",
	},
] as const satisfies readonly OsShellNavigationItem[];

/**
 * The sidebar groups destinations by what people come to do, like the
 * Cloudflare dashboard: their work, their team, what Tedix connects to, and
 * account management last.
 */
export const OS_SHELL_NAVIGATION_SECTIONS = [
	{
		get label() {
			return OS_COPY.navigationGroups.work;
		},
		items: [
			surfaceItem("work"),
			surfaceItem("chat"),
			surfaceItem("workspaces"),
			surfaceItem("outputs"),
		],
	},
	{
		get label() {
			return OS_COPY.navigationGroups.team;
		},
		items: [surfaceItem("team"), surfaceItem("skills"), surfaceItem("brain")],
	},
	{
		get label() {
			return OS_COPY.navigationGroups.connect;
		},
		items: [
			surfaceItem("gateways"),
			{
				id: "connections",
				get label() {
					return OS_COPY.navigation.connections;
				},
				path: "/admin/connections",
			},
			surfaceItem("sites"),
		],
	},
	{
		get label() {
			return OS_COPY.navigationGroups.manage;
		},
		items: [
			surfaceItem("computers"),
			...(isLocalSession()
				? []
				: [surfaceItem("compute", () => OS_COPY.navigation.usage)]),
			{
				id: "settings",
				get label() {
					return OS_COPY.navigation.settings;
				},
				path: "/account/settings/workspace",
			},
		],
	},
] as const satisfies readonly OsShellNavigationSection[];

export function isOsShellNavigationItemActive(
	item: OsShellNavigationItem,
	pathname: string,
): boolean {
	const path = pathname.replace(/(.)\/$/, "$1");
	switch (item.id) {
		case "home":
			return path === "/";
		case "workspaces":
			return path === "/workspaces" || path.startsWith("/workspace/");
		// The gateway and the apps it is filled from are one surface.
		case "gateways":
			return path.startsWith("/apps") || path.startsWith("/explore/apps");
		case "connections":
			return path === "/admin/connections" || path === "/account/connections";
		case "settings":
			return (
				path === "/admin" ||
				path.startsWith("/account/settings") ||
				(path.startsWith("/admin/") && path !== "/admin/connections")
			);
		default:
			return path === item.path || path.startsWith(`${item.path}/`);
	}
}

type RouteTitles = Partial<
	Record<
		"output" | "skill" | "app" | "catalogApp" | "workspace" | "site",
		string
	>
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
	if (!match) return { crumbs: [{ label: "Page not found" }] };
	const chain = osPageParents(match.page);
	// Every settings page reads "Settings › <page>", the same name the
	// Settings menu shows, whether it lives under /account or /admin. The
	// root is a label, not a link: the admin overview is not open to everyone.
	if (match.page.id === "admin")
		return {
			section: OS_COPY.navigation.settings,
			crumbs: [{ label: SETTINGS_PAGES.workspace.label }],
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

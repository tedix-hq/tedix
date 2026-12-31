import { germanCopy } from "@/shared/os-copy-de";
import { computer } from "@/lib/this-computer";
import {
	useEffect,
	useRef,
	useState,
	type ComponentType,
	type CSSProperties,
	type ReactNode,
} from "react";
import { useRouter } from "@tanstack/react-router";
import {
	Bell,
	Brain,
	Buildings,
	CaretDown,
	Code,
	CreditCard,
	Desktop,
	Eye,
	GearSix,
	Key,
	PlugsConnected,
	Path,
	ShieldCheck,
	UserCircle,
} from "@phosphor-icons/react";
import { canAccessAdminSection } from "@/components/admin-layout";
import { Button } from "@/components/kumo/button";
import { SearchInput } from "@/components/kumo/search-input";
import { findPacingSetting } from "@/components/subscription-pacing-search";
import { ListSkeleton } from "@/components/list-skeleton";
import { PageLane } from "@/components/kumo/page";
import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarProvider,
	useSidebar,
} from "@/components/kumo/sidebar";
import { desktopShell } from "@/lib/desktop-shell";
import { isLocalSession } from "@/lib/local-inference";
import { matchOsPage } from "@/lib/os-navigation";
import { getOsSurface } from "@/lib/os-surfaces";
import { resolveOsShellRouteContext } from "@/lib/os-shell-navigation";
import {
	ACCOUNT_SETTINGS_PATH,
	SETTINGS_PAGES,
	settingsPagePath,
	type SettingsPageId,
} from "@/lib/os-settings-pages";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { OS_COPY } from "@/shared/os-copy";

type SettingsItem = {
	path: string;
	label: string;
	icon: ComponentType<{ className?: string; size?: number }>;
};
type SettingsGroup = { label: string; items: SettingsItem[] };

function surfaceItem(id: "blueprints" | "widget" | "audit"): SettingsItem {
	const surface = getOsSurface(id);
	return { path: surface.path, label: surface.label, icon: SURFACE_ICONS[id] };
}

/**
 * A settings page named by its own header trail, so the menu and
 * "Settings › page" (and the tab title) can never differ.
 */
function pageItem(path: string, icon: SettingsItem["icon"]): SettingsItem {
	const label = resolveOsShellRouteContext(path).crumbs.at(-1)?.label;
	if (!label) throw new Error(`No header trail for ${path}`);
	return { path, label, icon };
}

function settingsItem(
	page: SettingsPageId,
	icon: SettingsItem["icon"],
): SettingsItem {
	return {
		path: settingsPagePath(page),
		label: SETTINGS_PAGES[page].label,
		icon,
	};
}

function settingsGroups({
	pending,
	isAdmin,
	canManageBilling,
	canReadBilling,
	isDesktop,
}: {
	pending: boolean;
	isAdmin: boolean;
	canManageBilling: boolean;
	canReadBilling: boolean;
	isDesktop: boolean;
}): SettingsGroup[] {
	const admin = (...items: SettingsItem[]) => (isAdmin ? items : []);
	const local = isLocalSession();
	const personal: SettingsGroup[] = [
		{
			label: isDesktop
				? germanCopy("Account", "Konto")
				: germanCopy("Personal", "Persönlich"),
			items: [
				pageItem("/account/profile", UserCircle),
				settingsItem("preferences", GearSix),
				settingsItem("notifications", Bell),
				...(local ? [] : [settingsItem("memory", Brain)]),
				...(local ? [] : [settingsItem("organizations", Buildings)]),
			],
		},
		{
			label: `On this ${computer}`,
			items: isDesktop
				? [
						settingsItem("coding-tools", Code),
						settingsItem("this-mac", Desktop),
					]
				: [],
		},
	];
	// Permission checks insert links throughout the remaining groups.
	if (pending) return personal;
	const usage = local ? [] : [pageItem("/usage", SURFACE_ICONS.compute)];
	const billing = local
		? []
		: [
				...(canManageBilling ? [pageItem("/admin/billing", CreditCard)] : []),
				...(isAdmin && (canReadBilling || canManageBilling)
					? [pageItem("/admin/payments", CreditCard)]
					: []),
			];
	return [
		...personal,
		{
			label: local
				? germanCopy("Tedix settings", "Tedix-Einstellungen")
				: germanCopy("Organization", "Organisation"),
			items: [
				settingsItem("workspace", Buildings),
				settingsItem("routing", Path),
				settingsItem("models", Path),
				...admin(
					...(local ? [] : [pageItem("/admin/organization", Buildings)]),
					pageItem("/admin/workspaces", Eye),
					pageItem("/admin/runtime-profiles", Path),
					pageItem("/admin/policy-packs", ShieldCheck),
				),
				surfaceItem("widget"),
				surfaceItem("blueprints"),
			],
		},
		{
			label: germanCopy("Connections", "Verbindungen"),
			items: [
				...admin(pageItem("/admin/api-keys", Key)),
				settingsItem("connected-agents", PlugsConnected),
			],
		},
		// Without a billing page to open, a Billing heading would promise one.
		...(billing.length
			? [
					{
						label: germanCopy("Billing", "Abrechnung"),
						items: [...usage, ...billing],
					},
					{
						label: germanCopy("History", "Verlauf"),
						items: [surfaceItem("audit")],
					},
				]
			: [
					{
						label: germanCopy("History", "Verlauf"),
						items: [...usage, surfaceItem("audit")],
					},
				]),
	];
}

export function isOsSettingsPath(pathname: string): boolean {
	const path = pathname.replace(/\/$/, "");
	return (
		path === "/admin" ||
		(path.startsWith("/admin/") && path !== "/admin/connections") ||
		path === ACCOUNT_SETTINGS_PATH ||
		path.startsWith(`${ACCOUNT_SETTINGS_PATH}/`) ||
		matchOsPage(path)?.page.settings === true
	);
}

/** Settings share their existing routes so saved links and read permissions survive. */
export function OsSettingsFrame({
	pathname,
	children,
}: {
	pathname: string;
	children: ReactNode;
}) {
	const context = useOsOperationalContext();
	const isAdmin = context.data?.authority
		? canAccessAdminSection(context.data.authority)
		: false;
	const canManageBilling =
		context.data?.authority.permissions.includes("billing:manage") ?? false;
	const canReadBilling =
		context.data?.authority.permissions.includes("billing:read") ?? false;
	if (!isOsSettingsPath(pathname)) return children;
	const groups = settingsGroups({
		pending: context.isPending,
		isAdmin,
		canManageBilling,
		canReadBilling,
		isDesktop: Boolean(desktopShell()),
	});
	const path = pathname.replace(/\/$/, "");
	const [active] = groups
		.flatMap((group) => group.items)
		.filter((item) => path === item.path || path.startsWith(`${item.path}/`))
		.sort((a, b) => b.path.length - a.path.length);
	return (
		<SidebarProvider
			contained
			collapsible="offcanvas"
			mobileBreakpoint={820}
			className="h-auto min-h-0 flex-1 bg-transparent [--sidebar-bg:var(--color-kumo-base)]"
			style={{ "--sidebar-width": "224px" } as CSSProperties}
		>
			<SettingsNavigation
				activePath={active?.path}
				groups={groups}
				pending={context.isPending}
				pathname={pathname}
			/>
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				<SettingsMenuTrigger label={active?.label} />
				<div
					data-slot="settings-scroll"
					className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto"
				>
					<PageLane width="md">{children}</PageLane>
				</div>
			</div>
		</SidebarProvider>
	);
}

function SettingsNavigation({
	pending,
	activePath,
	groups,
	pathname,
}: {
	pending: boolean;
	activePath: string | undefined;
	groups: SettingsGroup[];
	pathname: string;
}) {
	const router = useRouter();
	const { isMobile, setOpenMobile, scrollItemIntoView } = useSidebar();
	const previousPathname = useRef(pathname);
	const [query, setQuery] = useState("");
	const search = query.trim().toLowerCase();
	const visibleGroups = search
		? groups.map((group) => ({
				...group,
				items: group.items.filter((item) =>
					item.label.toLowerCase().includes(search),
				),
			}))
		: groups;
	const pacing = !pending && findPacingSetting(search);
	if (pacing) visibleGroups.unshift({ label: pacing.context, items: [pacing] });
	const itemCount = visibleGroups.flatMap((group) => group.items).length;
	useEffect(() => {
		if (previousPathname.current !== pathname && isMobile) setOpenMobile(false);
		previousPathname.current = pathname;
	}, [pathname, isMobile, setOpenMobile]);
	useEffect(() => {
		if (!activePath) return;
		// Scrolls only the rail's own viewport, never the page around it.
		// Centred, because the menu fades out at its bottom edge.
		const reveal = () => scrollItemIntoView(activePath, { align: "center" });
		// Authority reads can prepend links after the pathname commits.
		reveal();
		// Router history restoration runs onRendered and can overwrite the reveal.
		return router.subscribe("onRendered", () => queueMicrotask(reveal));
	}, [activePath, itemCount, router, scrollItemIntoView]);
	return (
		<Sidebar aria-label={germanCopy("Settings menu", "Einstellungsmenü")}>
			{/* The header trail already names Settings on wide screens; the
			    phone sheet keeps a heading because it opens over the page. */}
			{isMobile ? (
				<SidebarHeader className="border-b">
					<GearSix aria-hidden size={16} className="text-kumo-subtle" />
					<span className="font-semibold text-kumo-strong type-tedix-control">
						{OS_COPY.navigation.settings}
					</span>
				</SidebarHeader>
			) : null}
			<div className="shrink-0 px-2 pt-2">
				<SearchInput
					aria-label={germanCopy(
						"Search settings",
						"Einstellungen durchsuchen",
					)}
					placeholder={germanCopy(
						"Search settings",
						"Einstellungen durchsuchen",
					)}
					value={query}
					onChange={(event) => setQuery(event.target.value)}
				/>
			</div>
			<SidebarContent>
				<nav
					aria-label={germanCopy("Settings sections", "Einstellungsbereiche")}
					className="grid gap-1"
				>
					{!pending && itemCount === 0 && (
						<p role="status" className="p-3 text-kumo-subtle type-tedix-body">
							{germanCopy(
								"No matching settings",
								"Keine passenden Einstellungen",
							)}
						</p>
					)}
					{visibleGroups.map((group) =>
						group.items.length ? (
							<SidebarGroup key={group.label}>
								<SidebarGroupLabel>{group.label}</SidebarGroupLabel>
								<SidebarMenu>
									{group.items.map((item) => (
										<SidebarMenuItem key={item.path} itemId={item.path}>
											<SidebarMenuButton
												active={item.path === activePath}
												aria-current={
													item.path === activePath ? "page" : undefined
												}
												data-settings-active={
													item.path === activePath ? "" : undefined
												}
												href={item.path}
												onClick={() => {
													if (isMobile) setOpenMobile(false);
												}}
												icon={item.icon}
											>
												{item.label}
											</SidebarMenuButton>
										</SidebarMenuItem>
									))}
								</SidebarMenu>
							</SidebarGroup>
						) : null,
					)}
					{pending && (
						<ListSkeleton
							label={
								isLocalSession()
									? germanCopy(
											"Loading settings",
											"Einstellungen werden geladen",
										)
									: germanCopy(
											"Loading organization settings",
											"Organisationseinstellungen werden geladen",
										)
							}
							rows={6}
							rowClassName="h-7"
						/>
					)}
				</nav>
			</SidebarContent>
			{/* Takes no space until the desktop app has an update to offer: it
			    pads the sidebar footer and puts its update button there. */}
			<SidebarFooter className="h-auto border-0" />
		</Sidebar>
	);
}

/** Phone row that opens the settings sheet and names the current section. */
function SettingsMenuTrigger({ label }: { label: string | undefined }) {
	const { isMobile, openMobile, toggleSidebar } = useSidebar();
	if (!isMobile) return null;
	return (
		<div className="shrink-0 border-b border-kumo-hairline bg-kumo-base px-2 py-1">
			<Button
				aria-expanded={openMobile}
				className="min-h-11 w-full justify-start gap-2"
				data-settings-menu=""
				onClick={toggleSidebar}
				variant="ghost"
			>
				<GearSix aria-hidden className="size-4 text-kumo-subtle" size={16} />
				{/* The header trail already reads Settings › page on phones. */}
				<span className="truncate">{label ?? OS_COPY.navigation.settings}</span>
				<CaretDown aria-hidden className="ml-auto size-4" size={16} />
			</Button>
		</div>
	);
}

import { germanCopy } from "@/shared/os-copy-de";
import { canAccessAdminSection } from "@/components/admin-layout";
import { GetStartedEntry } from "@/components/get-started";
import { Button } from "@/components/kumo/button";
import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	useSidebar,
} from "@/components/kumo/sidebar";
import { OsAccountMenu } from "@/components/os-account-menu";
import { OsOrganizationIdentity } from "@/components/os-organization-identity";
import { SearchShortcut } from "@/components/os-shell-search-shortcut";
import { SidebarPins } from "./sidebar-pins";
import { OsSidebarWorkspaces } from "@/components/os-sidebar-workspaces";
import { OsWorkspaceSwitcher } from "@/components/os-workspace-switcher";
import { UnreadBadge } from "@/components/unread-badge";
import { WorkNeedsYouCount } from "@/components/work-needs-you-count";
import { isTypingEvent } from "@/lib/keyboard";
import {
	isOsShellNavigationItemActive,
	OS_SHELL_HOME_NAVIGATION,
	OS_SHELL_NAVIGATION_SECTIONS,
	type OsShellNavigationItem,
} from "@/lib/os-shell-navigation";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import type { OsIdentity } from "@/lib/use-os-identity";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useUnreadNoticeCount } from "@/lib/workspace-unread";
import {
	GearSix,
	House,
	MagnifyingGlass,
	Plug,
	Tray,
} from "@phosphor-icons/react";
import { useRouterState } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

function navigationIcon(item: OsShellNavigationItem) {
	switch (item.id) {
		case "home":
			return House;
		case "inbox":
			return Tray;
		case "connections":
			return Plug;
		case "settings":
			return GearSix;
		default:
			return SURFACE_ICONS[item.id];
	}
}

/**
 * Kumo keeps the mobile sheet open across a client navigation; the shell has
 * always dismissed it, so re-assert that here rather than wiring an onClick
 * through every nav row.
 */
export function CloseMobileNavigationOnNavigate() {
	const { isMobile, setOpenMobile } = useSidebar();
	const href = useRouterState({ select: (state) => state.location.href });
	const previousHref = useRef(href);

	useEffect(() => {
		if (isMobile && previousHref.current !== href) setOpenMobile(false);
		previousHref.current = href;
	}, [href, isMobile, setOpenMobile]);

	return null;
}

export function SidebarKeyboardShortcut() {
	const { toggleSidebar } = useSidebar();
	useEffect(() => {
		const toggle = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				event.repeat ||
				event.altKey ||
				event.shiftKey ||
				!(event.metaKey || event.ctrlKey) ||
				event.key.toLowerCase() !== "b" ||
				isTypingEvent(event)
			)
				return;
			event.preventDefault();
			toggleSidebar();
		};
		window.addEventListener("keydown", toggle);
		return () => window.removeEventListener("keydown", toggle);
	}, [toggleSidebar]);
	return null;
}

/** Counts that ride on a row: decisions on Work, unread notices on Inbox. */
function NavigationCount({ item }: { item: OsShellNavigationItem }) {
	if (item.id === "work") return <WorkNeedsYouCount />;
	if (item.id === "inbox") return <InboxUnreadCount />;
	return null;
}

function InboxUnreadCount() {
	const { count, partial } = useUnreadNoticeCount();
	return (
		<UnreadBadge
			className="ml-auto group-data-[state=collapsed]/sidebar:hidden"
			count={count}
			label="unread"
			partial={partial}
		/>
	);
}

function SidebarNavigationItem({
	item,
	pathname,
	connectionsAttention,
}: {
	item: OsShellNavigationItem;
	pathname: string;
	connectionsAttention?: { href: string; count: number };
}) {
	const { state } = useSidebar();
	const active = isOsShellNavigationItemActive(item, pathname);
	const attention =
		item.id === "connections" ? connectionsAttention : undefined;
	const label = attention
		? `${item.label}, ${attention.count} ${attention.count === 1 ? "account needs" : "accounts need"} attention`
		: item.label;
	return (
		<SidebarMenuButton
			active={active}
			aria-current={active && pathname === item.path ? "page" : undefined}
			aria-label={state === "collapsed" || attention ? label : undefined}
			href={attention?.href ?? item.path}
			icon={
				attention ? (
					<span className="relative flex shrink-0 text-kumo-subtle">
						<Plug size={16} />
						<span className="absolute -end-0.5 -top-0.5 size-2 rounded-full bg-kumo-warning ring-2 ring-kumo-base" />
					</span>
				) : (
					navigationIcon(item)
				)
			}
			tooltip={label}
		>
			{item.label}
			{attention ? (
				<span
					aria-hidden="true"
					className="type-tedix-caption ml-auto rounded-full bg-kumo-warning-tint px-1.5 text-kumo-strong group-data-[state=collapsed]/sidebar:hidden"
				>
					{attention.count}
				</span>
			) : null}
			<NavigationCount item={item} />
		</SidebarMenuButton>
	);
}

/**
 * Settings and Connections open the organization's pages for people who can
 * manage it, and the person's own pages for everyone else.
 */
function useNavigationSections() {
	const authority = useOsOperationalContext().data?.authority;
	const admin = authority ? canAccessAdminSection(authority) : false;
	if (admin) return OS_SHELL_NAVIGATION_SECTIONS;
	return OS_SHELL_NAVIGATION_SECTIONS.map((section) => ({
		label: section.label,
		items: section.items.map((item): OsShellNavigationItem => {
			if (item.id === "settings")
				return { ...item, label: item.label, path: "/account/settings" };
			if (item.id === "connections")
				return { ...item, label: item.label, path: "/account/connections" };
			return item;
		}),
	}));
}

export function OsSidebar({
	identity,
	connectionsAttention,
	onOpenGetStarted,
	onOpenPalette,
	pathname,
	tenantLabel,
}: {
	identity: OsIdentity;
	connectionsAttention?: { href: string; count: number };
	onOpenGetStarted: () => void;
	onOpenPalette: () => void;
	pathname: string;
	tenantLabel: string;
}) {
	const { state } = useSidebar();
	const collapsed = state === "collapsed";
	const sections = useNavigationSections();
	const manage = sections.at(-1);

	return (
		<Sidebar aria-label="OS navigation">
			<SidebarHeader>
				<OsWorkspaceSwitcher>
					<OsOrganizationIdentity fallbackLabel={tenantLabel} />
				</OsWorkspaceSwitcher>
			</SidebarHeader>

			<SidebarGroup className="shrink-0 px-2 pb-1 coarse:group-data-[state=collapsed]/sidebar:px-1">
				{collapsed ? null : (
					<Button
						aria-keyshortcuts="Meta+K Control+K"
						className="my-2 flex !h-8 w-full justify-start gap-2 bg-kumo-base px-3 text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"
						onClick={onOpenPalette}
						size="sm"
						variant="outline"
					>
						<MagnifyingGlass size={16} />
						<span>{germanCopy("Search", "Suchen")}</span>
						<SearchShortcut />
					</Button>
				)}
				<SidebarGroup>
					<SidebarMenu aria-label="Start">
						{OS_SHELL_HOME_NAVIGATION.map((item) => (
							<SidebarNavigationItem
								item={item}
								key={item.id}
								pathname={pathname}
							/>
						))}
					</SidebarMenu>
				</SidebarGroup>
				{/* Up here, clear of the footer where the desktop app shows its update entry. */}
				<GetStartedEntry onOpen={onOpenGetStarted} />
			</SidebarGroup>
			<SidebarContent>
				<SidebarPins />
				{sections.slice(0, -1).map((section) => (
					<SidebarGroup key={section.label}>
						<SidebarGroupLabel>{section.label}</SidebarGroupLabel>
						<SidebarMenu aria-label={section.label}>
							{section.items.map((item) => (
								<SidebarNavigationItem
									item={item}
									key={item.id}
									pathname={pathname}
									connectionsAttention={connectionsAttention}
								/>
							))}
						</SidebarMenu>
					</SidebarGroup>
				))}
				<OsSidebarWorkspaces />
				{manage ? (
					<SidebarGroup>
						<SidebarGroupLabel>{manage.label}</SidebarGroupLabel>
						<SidebarMenu aria-label={manage.label}>
							{manage.items.map((item) => (
								<SidebarNavigationItem
									item={item}
									key={item.id}
									pathname={pathname}
								/>
							))}
						</SidebarMenu>
					</SidebarGroup>
				) : null}
			</SidebarContent>

			<SidebarFooter className="h-auto flex-col gap-1 border-r py-2 group-data-[state=collapsed]/sidebar:px-2 coarse:group-data-[state=collapsed]/sidebar:px-1">
				<OsAccountMenu identity={identity} />
			</SidebarFooter>
		</Sidebar>
	);
}

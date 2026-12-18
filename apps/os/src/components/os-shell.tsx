import { useQuery } from "@tanstack/react-query";
import { WithTooltip } from "@/components/kumo/tooltip";
import { toast } from "@/components/kumo/toast";
import { connectionsOverviewQueryOptions } from "@/lib/query-options/connections";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { useConnectionCompleteListener } from "@/lib/connections-actions";
import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import { Kbd } from "@/components/kumo/kbd";
import {
	isOsSettingsPath,
	OsSettingsFrame,
} from "@/components/os-settings-frame";
import { useOsLocale } from "@/lib/use-os-locale";
import { WorkActorDirectory } from "@/components/work-actor-directory";
import {
	OsTopbarActionsTargetContext,
	OsTopbarBreadcrumbsTargetContext,
	OsTopbarMenuContext,
} from "@/components/os-topbar-actions-context";
import {
	ArrowLeft,
	DotsThree,
	GearSix,
	House,
	List,
	MagnifyingGlass,
	Plug,
	Tray,
} from "@phosphor-icons/react";
import { useMediaQuery } from "@/lib/use-media-query";
import { isTypingEvent } from "@/lib/keyboard";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	Link,
	Outlet,
	useRouter,
	useRouterState,
} from "@tanstack/react-router";
import {
	lazy,
	type ReactNode,
	type RefObject,
	Suspense,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Button, buttonVariants } from "@/components/kumo/button";
import { desktopShell } from "@/lib/desktop-shell";
import { GetStartedEntry } from "@/components/get-started";
import {
	isOsShellNavigationItemActive,
	OS_SHELL_HOME_NAVIGATION,
	OS_SHELL_NAVIGATION_SECTIONS,
	type OsShellNavigationItem,
} from "@/lib/os-shell-navigation";
import { OsCommandPaletteContext } from "@/lib/os-command-palette-context";
import { canAccessAdminSection } from "@/components/admin-layout";
import { resolveOsTenant } from "@/shared/os-tenant";
import { OsShellBreadcrumbs } from "@/components/os-shell-breadcrumbs";
import { OS_COPY } from "@/shared/os-copy";
import { OsAccountMenu } from "@/components/os-account-menu";
import { SampleDataBadge } from "@/components/sample-data-badge";
import {
	Sidebar,
	SidebarContent,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupLabel,
	SidebarHeader,
	SidebarMenu,
	SidebarMenuButton,
	SidebarProvider,
	useSidebar,
} from "@/components/kumo/sidebar";
import { OsQuickChat } from "@/components/os-quick-chat";
import { OsOrganizationIdentity } from "@/components/os-organization-identity";
import { OsWorkspaceSwitcher } from "@/components/os-workspace-switcher";
import { OsSidebarWorkspaces } from "@/components/os-sidebar-workspaces";
import { TransportStatus } from "@/components/transport-status";
import { WorkNeedsYouCount } from "@/components/work-needs-you-count";
import { UnreadBadge } from "@/components/unread-badge";
import { useUnreadTotal } from "@/lib/workspace-unread";
import { SharedDeckInboxProvider } from "@/lib/shared-deck-inbox";
import { SupportGetHelp } from "@/components/support-get-help";
import { shouldUseWorkspaceWorkbench } from "@/lib/os-layout-routing";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { useOsIdentity } from "@/lib/use-os-identity";
import type { OsIdentity } from "@/lib/use-os-identity";
import {
	useOsDurableTheme,
	useOsOperationalContext,
	useOsOrganizationTheme,
} from "@/lib/use-os-preferences";

const FirstRunWelcome = lazy(() =>
	import("@/components/first-run-welcome").then((module) => ({
		default: module.FirstRunWelcome,
	})),
);

const GetStartedChecklist = lazy(() =>
	import("@/components/get-started").then((module) => ({
		default: module.GetStartedChecklist,
	})),
);

const OsCommandPalette = lazy(() =>
	import("@/components/os-command-palette").then((module) => ({
		default: module.OsCommandPalette,
	})),
);
const ApprovalNotifications = lazy(async () => ({
	default: (await import("@/components/approval-notifications"))
		.ApprovalNotifications,
}));

const WorkspaceToasts = lazy(async () => ({
	default: (await import("@/components/workspace-toasts")).WorkspaceToasts,
}));

const SIDEBAR_COLLAPSED_KEY = "tedix-os-sidebar-collapsed";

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
function CloseMobileNavigationOnNavigate() {
	const { isMobile, setOpenMobile } = useSidebar();
	const href = useRouterState({ select: (state) => state.location.href });
	const previousHref = useRef(href);

	useEffect(() => {
		if (isMobile && previousHref.current !== href) setOpenMobile(false);
		previousHref.current = href;
	}, [href, isMobile, setOpenMobile]);

	return null;
}

/**
 * Remembers the last page outside Settings for "Back to Tedix". It reads the
 * full URL on its own so a search change (opening a file in a workspace) does
 * not re-render the whole shell.
 */
function RememberOsPage({
	page,
	settingsOpen,
}: {
	page: RefObject<string | undefined>;
	settingsOpen: boolean;
}) {
	const href = useRouterState({ select: (state) => state.location.href });
	useEffect(() => {
		if (!settingsOpen) page.current = href;
	}, [href, page, settingsOpen]);
	return null;
}

function SidebarKeyboardShortcut() {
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

function SearchShortcut() {
	const isApple =
		typeof navigator !== "undefined" &&
		/Mac|iPhone|iPad/.test(navigator.userAgent);
	return <Kbd className="ms-auto">{isApple ? "⌘K" : "Ctrl+K"}</Kbd>;
}

/** Counts that ride on a row: decisions on Work, unread notices on Inbox. */
function NavigationCount({ item }: { item: OsShellNavigationItem }) {
	if (item.id === "work") return <WorkNeedsYouCount />;
	if (item.id === "inbox") return <InboxUnreadCount />;
	return null;
}

function InboxUnreadCount() {
	const unread = useUnreadTotal();
	return (
		<UnreadBadge
			className="ml-auto group-data-[state=collapsed]/sidebar:hidden"
			count={unread}
			label="unread"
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
			aria-label={label}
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

function OsSidebar({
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
						<span>Search</span>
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

function TopbarSearch({
	onOpenPalette,
	settingsOpen,
}: {
	onOpenPalette: () => void;
	settingsOpen: boolean;
}) {
	const { isMobile, state } = useSidebar();
	if (!settingsOpen && !isMobile && state === "expanded") return null;

	if (isMobile) {
		return (
			<WithTooltip label="Search (⌘/Ctrl+K)">
				<Button
					aria-label="Search"
					aria-keyshortcuts="Meta+K Control+K"
					onClick={onOpenPalette}
					size="icon-sm"
					variant="outline"
				>
					<MagnifyingGlass size={15} />
				</Button>
			</WithTooltip>
		);
	}

	return (
		<Button
			aria-label="Search"
			aria-keyshortcuts="Meta+K Control+K"
			onClick={onOpenPalette}
			size="sm"
			title="Search (⌘/Ctrl+K)"
			variant="outline"
		>
			<MagnifyingGlass size={15} />
			<span>Search</span>
			<SearchShortcut />
		</Button>
	);
}

/** Only the mobile sheet needs a hamburger; the rail owns its own trigger. */
function MobileNavigationTrigger() {
	const { isMobile, openMobile, toggleSidebar } = useSidebar();
	if (!isMobile) return null;
	return (
		<WithTooltip label="Toggle navigation">
			<Button
				aria-label="Toggle navigation"
				aria-expanded={openMobile}
				aria-keyshortcuts="Meta+B Control+B"
				data-sidebar="trigger"
				onClick={toggleSidebar}
				size="icon-sm"
				variant="ghost"
			>
				<List size={18} />
			</Button>
		</WithTooltip>
	);
}

function SettingsBack({ href }: { href: string | undefined }) {
	const router = useRouter();
	const exit = async () => {
		// An app-menu Settings view starts directly on Settings in its own view.
		if (!href)
			await desktopShell()
				?.action("close-settings")
				.catch(() => {});
		await router.navigate({ href: href ?? "/" });
	};
	return (
		<Button
			aria-label="Leave settings"
			icon={<ArrowLeft size={16} />}
			onClick={() => void exit()}
			size="sm"
			variant="ghost"
		>
			<span className="max-sm:sr-only">Back to Tedix</span>
		</Button>
	);
}

export function OsShell({
	workspaceContent,
}: {
	workspaceContent?: ReactNode;
}) {
	const profile = useQuery(userProfileQueryOptions());
	const attentionQuery = useQuery({
		...connectionsOverviewQueryOptions({
			scope: "my_accounts",
			status: "attention",
			limit: 100,
		}),
		refetchOnWindowFocus: "always",
		refetchOnMount: "always",
	});
	const personalAttention = attentionQuery.data;
	const expiredAccounts = useRef<Set<string> | undefined>(undefined);
	useEffect(() => {
		// The first fresh snapshot establishes the baseline. An incomplete read
		// must not turn an unverified account into a new expiry on the next focus.
		if (
			!attentionQuery.isFetchedAfterMount ||
			!personalAttention?.verificationComplete
		)
			return;
		const previous = expiredAccounts.current;
		const next = new Set(
			personalAttention.rows
				.filter((row) => row.accountState === "expired")
				.map((row) =>
					JSON.stringify([row.provider.appId, row.connectionInstanceId]),
				),
		);
		expiredAccounts.current = next;
		if (!previous) return;
		const count = [...next].filter((key) => !previous.has(key)).length;
		if (count)
			toast.warning(
				count === 1
					? "A personal connection expired"
					: `${count} personal connections expired`,
			);
	}, [attentionQuery.isFetchedAfterMount, personalAttention]);
	useConnectionCompleteListener(
		useCallback(({ appId, effectiveScope, connectionInstanceId }) => {
			if (
				effectiveScope === "user" &&
				expiredAccounts.current?.has(
					JSON.stringify([appId, connectionInstanceId]),
				)
			)
				toast.success("Personal connection restored");
		}, []),
	);
	const attentionAccount =
		personalAttention?.rows.find((row) => row.accountState === "expired") ??
		personalAttention?.rows[0];
	const connectionsAttention =
		personalAttention && attentionAccount
			? {
					href: buildConnectionSetupUrl({
						providerId: attentionAccount.provider.appId,
						scope: "user",
						connectionInstanceId: attentionAccount.connectionInstanceId,
					}),
					count: personalAttention.total,
				}
			: undefined;
	useOsLocale();
	const phone = useMediaQuery("(max-width: 819px)");
	const wideWorkspace = useMediaQuery("(min-width: 1440px)");
	const tabletWorkspace = useMediaQuery("(min-width: 960px)");
	const mainContent = useRef<HTMLElement>(null);
	const overflowTrigger = useRef<HTMLButtonElement>(null);
	const [menuActions, setMenuActions] = useState<HTMLDivElement | null>(null);
	const [paletteOpen, setPaletteOpen] = useState(false);
	const openPalette = useCallback(() => setPaletteOpen(true), []);
	const [topbarActions, setTopbarActions] = useState<HTMLDivElement | null>(
		null,
	);
	const [topbarBreadcrumbs, setTopbarBreadcrumbs] =
		useState<HTMLDivElement | null>(null);
	// One Get started dialog at a time. A newly created organization opens the
	// welcome through `?setup=1`; a new account opens it until it is finished.
	const [getStarted, setGetStarted] = useState<"welcome" | "checklist" | null>(
		() =>
			new URLSearchParams(window.location.search).get("setup") === "1"
				? "welcome"
				: null,
	);
	const getStartedOpen =
		profile.data?.welcomeCompleted === false ? "welcome" : getStarted;
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});
	const settingsOpen = isOsSettingsPath(pathname);
	const previousOsPage = useRef<string | undefined>(undefined);
	const identity = useOsIdentity();
	// Also the app-wide hydration point for durable preferences: mounting this
	// applies the stored theme/density/motion/contrast/locale to every surface,
	// not just the settings page.
	useOsDurableTheme();
	useOsOrganizationTheme();
	const tenant = resolveOsTenant(window.location.hostname);
	const tenantLabel =
		tenant.kind === "local"
			? tenant.slug || "Local workspace"
			: tenant.kind === "tenant"
				? tenant.slug
				: "Tedix";
	const workspaceWorkbench = shouldUseWorkspaceWorkbench(pathname);
	// An open workspace keeps the main navigation as an icon rail until the
	// screen has room for the full sidebar. Phones open it from the
	// workspace's bottom bar instead.
	const showNavigation =
		!settingsOpen && (!workspaceWorkbench || tabletWorkspace);
	const compactNavigation = workspaceWorkbench && !wideWorkspace;

	useEffect(() => {
		// A workspace opens its own palette (with workspace commands) from a
		// document listener, which runs first and marks the event handled.
		const handleShortcut = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				setPaletteOpen((open) => !open);
			}
		};
		window.addEventListener("keydown", handleShortcut);
		return () => window.removeEventListener("keydown", handleShortcut);
	}, []);

	return (
		<OsCommandPaletteContext.Provider value={openPalette}>
			<SharedDeckInboxProvider>
				<Suspense fallback={null}>
					<WorkspaceToasts />
					{getStartedOpen === "welcome" ? (
						<FirstRunWelcome onDone={() => setGetStarted(null)} />
					) : getStartedOpen === "checklist" ? (
						<GetStartedChecklist onClose={() => setGetStarted(null)} />
					) : null}
				</Suspense>
				<OsTopbarMenuContext.Provider
					value={
						phone && !workspaceWorkbench
							? { target: menuActions, anchor: overflowTrigger }
							: null
					}
				>
					<DropdownMenu>
						<SidebarProvider
							className="os-shell"
							collapsedStorageKey={SIDEBAR_COLLAPSED_KEY}
							widthStorageKey="tedix-os-sidebar-width"
							compact={compactNavigation}
							resizable
							peekable
						>
							<a
								href="#os-main-content"
								className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-md focus:bg-kumo-base focus:px-4 focus:py-3 focus:text-kumo-default focus:shadow-tedix-floating focus:outline-2 focus:outline-kumo-focus"
								onClick={(event) => {
									event.preventDefault();
									mainContent.current?.focus();
								}}
							>
								Skip to main content
							</a>
							<CloseMobileNavigationOnNavigate />
							<RememberOsPage
								page={previousOsPage}
								settingsOpen={settingsOpen}
							/>
							{showNavigation ? <SidebarKeyboardShortcut /> : null}
							{showNavigation ? (
								<OsSidebar
									identity={identity}
									connectionsAttention={connectionsAttention}
									onOpenGetStarted={() => setGetStarted("checklist")}
									onOpenPalette={openPalette}
									pathname={pathname}
									tenantLabel={tenantLabel}
								/>
							) : null}

							<div className="os-main flex-1">
								<header
									className="topbar"
									data-settings-header={settingsOpen || undefined}
									data-workspace-header={workspaceWorkbench || undefined}
								>
									{settingsOpen ? (
										<SettingsBack href={previousOsPage.current} />
									) : workspaceWorkbench ? (
										<Link
											aria-label={OS_COPY.workspace.allWorkspaces}
											className={buttonVariants({
												size: "icon",
												variant: "ghost",
												className: "shrink-0 sm:hidden",
											})}
											to="/workspaces"
										>
											<ArrowLeft size={16} />
										</Link>
									) : (
										<MobileNavigationTrigger />
									)}
									<div className="topbar-context" aria-label="Current route">
										{workspaceWorkbench ? (
											<>
												<div
													ref={setTopbarBreadcrumbs}
													className="peer flex min-w-0 items-center gap-2 empty:hidden"
												/>
												<div className="min-w-0 peer-not-empty:hidden">
													<OsShellBreadcrumbs pathname={pathname} />
												</div>
											</>
										) : (
											<OsShellBreadcrumbs pathname={pathname} />
										)}
									</div>
									<div className="topbar-actions">
										{!phone || workspaceWorkbench ? (
											<div
												ref={setTopbarActions}
												className="flex shrink-0 items-center gap-2 empty:hidden"
												data-slot="shell-page-actions"
											/>
										) : null}
										{workspaceWorkbench ? null : (
											<>
												{phone ? null : <SampleDataBadge />}
												<SupportGetHelp organization={tenantLabel} />
												<Suspense fallback={null}>
													<ApprovalNotifications />
												</Suspense>
											</>
										)}
										<TopbarSearch
											onOpenPalette={openPalette}
											settingsOpen={settingsOpen}
										/>
										{workspaceWorkbench ? (
											<div className="max-sm:hidden">
												<TransportStatus />
											</div>
										) : phone ? (
											<>
												<DropdownMenuTrigger
													render={
														<Button
															ref={overflowTrigger}
															aria-label="More options"
															size="icon"
															variant="ghost"
														>
															<DotsThree size={20} />
														</Button>
													}
												/>
												<DropdownMenuContent align="end">
													<div
														ref={setTopbarActions}
														className="flex flex-col"
													/>
													<div ref={setMenuActions} className="flex flex-col" />
													<SampleDataBadge />
													<TransportStatus />
												</DropdownMenuContent>
											</>
										) : (
											<TransportStatus />
										)}
									</div>
								</header>
								<main
									ref={mainContent}
									id="os-main-content"
									tabIndex={-1}
									className="route-content"
								>
									<OsTopbarActionsTargetContext.Provider value={topbarActions}>
										<OsTopbarBreadcrumbsTargetContext.Provider
											value={topbarBreadcrumbs}
										>
											<WorkActorDirectory>
												<OsSettingsFrame pathname={pathname}>
													{workspaceContent ?? <Outlet />}
												</OsSettingsFrame>
											</WorkActorDirectory>
										</OsTopbarBreadcrumbsTargetContext.Provider>
									</OsTopbarActionsTargetContext.Provider>
								</main>
							</div>
							{paletteOpen ? (
								<Suspense fallback={null}>
									<OsCommandPalette
										open={paletteOpen}
										onOpenChange={setPaletteOpen}
									/>
								</Suspense>
							) : null}
							{workspaceWorkbench ? null : <OsQuickChat />}
						</SidebarProvider>
					</DropdownMenu>
				</OsTopbarMenuContext.Provider>
			</SharedDeckInboxProvider>
		</OsCommandPaletteContext.Provider>
	);
}

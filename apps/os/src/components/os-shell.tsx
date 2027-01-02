import { germanCopy } from "@/shared/os-copy-de";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { OpenGetStartedContext } from "@/components/get-started";
import { useQuery } from "@tanstack/react-query";
import { toast } from "@/components/kumo/toast";
import { HomeOutageContext, useHomeOutage } from "@/lib/home-outage";
import { isPoppedOutWindow } from "@/lib/desktop-pop-out";
import { optionalLazy } from "@/lib/optional-lazy";
import { connectionsOverviewQueryOptions } from "@/lib/query-options/connections";
import {
	operationalContextQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import { useConnectionCompleteListener } from "@/lib/connections-hooks";
import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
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
import { OsShellHeader } from "@/components/os-shell-header";
import { OsLanguageSwitch } from "@/components/os-language-switch";
import { LoadingArea } from "@/components/loading-area";
import { ChatImportProgressLine } from "@/components/chat-import-progress-line";
import {
	CloseMobileNavigationOnNavigate,
	OsSidebar,
	SidebarKeyboardShortcut,
} from "@/components/os-shell-navigation-rail";
import { DropdownMenu } from "@/components/kumo/dropdown-menu";
import { SidebarProvider } from "@/components/kumo/sidebar";
import { focusWhenDropped } from "@/lib/focus-when-dropped";
import { useMediaQuery } from "@/lib/use-media-query";
import {
	Outlet,
	type ParsedLocation,
	useRouter,
	useRouterState,
} from "@tanstack/react-router";
import {
	type ReactNode,
	type RefObject,
	Suspense,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { OsCommandPaletteContext } from "@/lib/os-command-palette-context";
import { registerOfflineShell } from "@/lib/os-offline-shell";
import { resolveOsTenant } from "@/shared/os-tenant";
import { OsQuickChat } from "@/components/os-quick-chat";
import { SharedDeckInboxProvider } from "@/lib/shared-deck-inbox";
import { shouldUseWorkspaceWorkbench } from "@/lib/os-layout-routing";
import { useOsIdentity } from "@/lib/use-os-identity";
import {
	useOsOrganizationTheme,
	useOsShellPreferences,
} from "@/lib/use-os-preferences";

const FirstRunWelcome = optionalLazy(
	async () => (await import("@/components/first-run-welcome")).FirstRunWelcome,
);

const GetStartedChecklist = optionalLazy(
	async () =>
		(await import("@/components/get-started-checklist")).GetStartedChecklist,
);

const OsCommandPalette = optionalLazy(
	async () =>
		(await import("@/components/os-command-palette")).OsCommandPalette,
);

const UnsavedAnswerToasts = optionalLazy(
	async () =>
		(await import("@/components/unsaved-answer-toasts")).UnsavedAnswerToasts,
);
const WorkspaceToasts = optionalLazy(
	async () => (await import("@/components/workspace-toasts")).WorkspaceToasts,
);

const SIDEBAR_COLLAPSED_KEY = "tedix-os-sidebar-collapsed";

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

/**
 * A page change that removes the focused link or menu drops focus on the body,
 * so the main region takes it. Going back to a page is left alone, because that
 * page restores its own place.
 */
function FocusNewPage({ main }: { main: RefObject<HTMLElement | null> }) {
	const router = useRouter();
	useEffect(() => {
		let stopWatching: (() => void) | undefined;
		// Read from the history index: the page can resolve before a history
		// subscriber added here hears that it was a step back.
		const returning = ({
			fromLocation,
			toLocation,
		}: {
			fromLocation?: ParsedLocation;
			toLocation: ParsedLocation;
		}) =>
			(toLocation.state.__TSR_index ?? 0) <
			(fromLocation?.state.__TSR_index ?? 0);
		const stopBefore = router.subscribe("onBeforeNavigate", (event) => {
			if (!event.pathChanged) return;
			stopWatching?.();
			// Pages restore their place only while focus is on the body.
			if (returning(event) && document.activeElement === main.current)
				main.current?.blur();
		});
		const stopResolved = router.subscribe("onResolved", (event) => {
			// A new filter or tab on the same page keeps the watch already running.
			if (!event.pathChanged) return;
			stopWatching?.();
			if (!event.fromLocation) return;
			// Settings hide the menu they were opened from, so nothing there
			// waits to take focus back.
			if (returning(event) && !isOsSettingsPath(event.fromLocation.pathname))
				return;
			stopWatching = focusWhenDropped(() => main.current);
		});
		return () => {
			stopWatching?.();
			stopBefore();
			stopResolved();
		};
	}, [main, router]);
	return null;
}

/** An account that worked and now has to be connected again. */
const stoppedWorking = (row: ConnectionInventoryRow) =>
	row.recordedState === "expired" || row.refusedAt !== undefined;

export function OsShell({
	workspaceContent,
	pageUnavailable = false,
}: {
	workspaceContent?: ReactNode;
	/** A workspace that did not load has no bar of its own to leave it by. */
	pageUnavailable?: boolean;
}) {
	const profile = useQuery(userProfileQueryOptions());
	// The problems recorded by earlier checks: asking the sign-in provider about
	// every account here would do so on each page load and window focus.
	const attentionQuery = useQuery({
		...connectionsOverviewQueryOptions({
			scope: "my_accounts",
			status: "attention",
			accountChecks: "later",
			limit: 100,
		}),
		refetchOnWindowFocus: "always",
		refetchOnMount: "always",
	});
	const personalAttention = attentionQuery.data;
	const expiredAccounts = useRef<Set<string> | undefined>(undefined);
	useEffect(() => {
		// The first fresh snapshot establishes the baseline.
		if (!attentionQuery.isFetchedAfterMount || !personalAttention) return;
		const previous = expiredAccounts.current;
		const next = new Set(
			personalAttention.rows
				.filter(stoppedWorking)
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
					? "A personal connection stopped working"
					: `${count} personal connections stopped working`,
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
		personalAttention?.rows.find(stoppedWorking) ?? personalAttention?.rows[0];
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
	const [paletteOpener, setPaletteOpener] = useState<HTMLElement | null>();
	const paletteOpen = paletteOpener !== undefined;
	const openPalette = useCallback((trigger?: HTMLElement) => {
		const focused = trigger ?? document.activeElement;
		setPaletteOpener(focused instanceof HTMLElement ? focused : null);
	}, []);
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
	const homeOutage = useHomeOutage(
		pathname === "/" && !workspaceContent,
		profile,
		attentionQuery,
	);
	const settingsOpen = isOsSettingsPath(pathname);
	const previousOsPage = useRef<string | undefined>(undefined);
	const identity = useOsIdentity();
	// Also the app-wide hydration point for durable preferences: mounting this
	// applies the stored theme/density/motion/contrast/locale to every surface,
	// not just the settings page.
	const {
		canSetLocale,
		loading: loadingPreferences,
		setLocale,
	} = useOsShellPreferences();
	useOsOrganizationTheme();
	const tenant = resolveOsTenant(window.location.hostname);
	// A local installation has no organization directory to read the name from.
	const context = useQuery(operationalContextQueryOptions());
	const tenantLabel =
		tenant.kind === "local"
			? context.data?.organization.name || tenant.slug || "Local workspace"
			: tenant.kind === "tenant"
				? tenant.slug
				: "Tedix";
	const workspaceWorkbench =
		!pageUnavailable && shouldUseWorkspaceWorkbench(pathname);
	// An open workspace keeps the main navigation as an icon rail until the
	// screen has room for the full sidebar. Phones open it from the
	// workspace's bottom bar instead.
	// A chat's own window shows the chat and no way around the app.
	const showNavigation =
		!isPoppedOutWindow() &&
		!settingsOpen &&
		(!workspaceWorkbench || tabletWorkspace);
	const compactNavigation = workspaceWorkbench && !wideWorkspace;

	useEffect(() => {
		// A workspace opens its own palette (with workspace commands) from a
		// document listener, which runs first and marks the event handled.
		const handleShortcut = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || isPoppedOutWindow())
				return;
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				const focused = document.activeElement;
				const opener = focused instanceof HTMLElement ? focused : null;
				setPaletteOpener((current) =>
					current === undefined ? opener : undefined,
				);
			}
		};
		window.addEventListener("keydown", handleShortcut);
		return () => window.removeEventListener("keydown", handleShortcut);
	}, []);

	// Give a saved language a chance to load before showing Home or the welcome.
	// Home loads hidden meanwhile, so its own reads do not wait for the language.
	const languageLoading = loadingPreferences ? (
		<LoadingArea
			className="h-[var(--viewport-tedix-height)]"
			label={germanCopy("Loading", "Wird geladen")}
		/>
	) : null;
	if (languageLoading && getStartedOpen === "welcome") return languageLoading;
	const hideForLanguage = loadingPreferences && pathname === "/";

	const languageSwitch = (
		<OsLanguageSwitch ready={canSetLocale} onChange={setLocale} />
	);
	const headerLanguageSwitch = (
		<OsLanguageSwitch
			ready={canSetLocale}
			onChange={setLocale}
			inMenu={phone}
		/>
	);
	const shell = (
		<OsCommandPaletteContext.Provider value={openPalette}>
			<SharedDeckInboxProvider>
				<Suspense fallback={null}>
					<WorkspaceToasts />
					<UnsavedAnswerToasts />
					{getStartedOpen === "welcome" ? (
						<FirstRunWelcome
							languageSwitch={languageSwitch}
							onDone={() => setGetStarted(null)}
						/>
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
							<span
								hidden
								data-tedix-browser-person={profile.data?.id}
								data-tedix-browser-organization={context.data?.organization.id}
							/>
							<a
								href="#os-main-content"
								className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-md focus:bg-kumo-base focus:px-4 focus:py-3 focus:text-kumo-default focus:shadow-tedix-floating focus:outline-2 focus:outline-kumo-focus"
								onClick={(event) => {
									event.preventDefault();
									mainContent.current?.focus();
								}}
							>
								{germanCopy("Skip to main content", "Zum Hauptinhalt springen")}
							</a>
							<CloseMobileNavigationOnNavigate />
							<FocusNewPage main={mainContent} />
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
									onOpenPalette={() => openPalette()}
									pathname={pathname}
									tenantLabel={tenantLabel}
								/>
							) : null}

							<div className="os-main flex-1">
								<OsShellHeader
									actionsRef={setTopbarActions}
									breadcrumbsRef={setTopbarBreadcrumbs}
									languageSwitch={
										pathname === "/" ? headerLanguageSwitch : null
									}
									menuActionsRef={setMenuActions}
									onOpenPalette={() => openPalette()}
									overflowTriggerRef={overflowTrigger}
									pathname={pathname}
									phone={phone}
									previousPage={previousOsPage.current}
									settingsOpen={settingsOpen}
									tenantLabel={tenantLabel}
									workspaceWorkbench={workspaceWorkbench}
								/>
								<ChatImportProgressLine />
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
													<OpenGetStartedContext.Provider
														value={() => setGetStarted("checklist")}
													>
														{workspaceContent ?? <Outlet />}
													</OpenGetStartedContext.Provider>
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
										onOpenChange={(open) => {
											if (!open) setPaletteOpener(undefined);
										}}
										returnFocusTo={paletteOpener}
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
	return (
		<HomeOutageContext.Provider value={homeOutage}>
			{hideForLanguage ? languageLoading : null}
			<div className={hideForLanguage ? "hidden" : "contents"}>{shell}</div>
		</HomeOutageContext.Provider>
	);
}

registerOfflineShell(OsShell);

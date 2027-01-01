import { germanCopy } from "@/shared/os-copy-de";
import { Button, buttonVariants } from "@/components/kumo/button";
import {
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { useSidebar } from "@/components/kumo/sidebar";
import { WithTooltip } from "@/components/kumo/tooltip";
import { OsShellBreadcrumbs } from "@/components/os-shell-breadcrumbs";
import { PhotoCapture } from "@/components/photo-capture";
import { SearchShortcut } from "@/components/os-shell-search-shortcut";
import { SampleDataBadge } from "@/components/sample-data-badge";
import { SupportGetHelp } from "@/components/support-get-help";
import { TransportStatus } from "@/components/transport-status";
import { isPoppedOutWindow } from "@/lib/desktop-pop-out";
import { optionalLazy } from "@/lib/optional-lazy";
import { desktopShell } from "@/lib/desktop-shell";
import { workspaceTemplateReturnHref } from "@/lib/os-layout-routing";
import { OS_COPY } from "@/shared/os-copy";
import {
	ArrowLeft,
	DotsThree,
	DotsThreeVertical,
	List,
	MagnifyingGlass,
} from "@phosphor-icons/react";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import { type ReactNode, type RefObject, Suspense } from "react";

const ApprovalNotifications = optionalLazy(
	async () =>
		(await import("@/components/approval-notifications")).ApprovalNotifications,
);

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
					aria-label={germanCopy("Search", "Suchen")}
					aria-keyshortcuts="Meta+K Control+K"
					onClick={onOpenPalette}
					size="icon"
					variant="ghost"
				>
					<MagnifyingGlass size={20} />
				</Button>
			</WithTooltip>
		);
	}

	return (
		<Button
			aria-keyshortcuts="Meta+K Control+K"
			onClick={onOpenPalette}
			size="sm"
			variant="outline"
		>
			<MagnifyingGlass size={15} />
			<span>{germanCopy("Search", "Suchen")}</span>
			<SearchShortcut />
		</Button>
	);
}

/** Only the mobile sheet needs a hamburger; the rail owns its own trigger. */
function MobileNavigationTrigger() {
	const { isMobile, openMobile, toggleSidebar } = useSidebar();
	if (!isMobile || isPoppedOutWindow()) return null;
	return (
		<WithTooltip
			label={germanCopy("Toggle navigation", "Navigation ein- oder ausblenden")}
		>
			<Button
				aria-label={germanCopy(
					"Toggle navigation",
					"Navigation ein- oder ausblenden",
				)}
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

function SettingsBack({
	href,
	label,
}: {
	href: string | undefined;
	label: string;
}) {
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
			icon={<ArrowLeft size={16} />}
			onClick={() => void exit()}
			size="sm"
			variant="ghost"
		>
			<span className="max-sm:sr-only">{label}</span>
		</Button>
	);
}

export function OsShellHeader({
	actionsRef,
	breadcrumbsRef,
	languageSwitch,
	menuActionsRef,
	onOpenPalette,
	overflowTriggerRef,
	pathname,
	phone,
	previousPage,
	settingsOpen,
	tenantLabel,
	workspaceWorkbench,
}: {
	actionsRef: (node: HTMLDivElement | null) => void;
	breadcrumbsRef: (node: HTMLDivElement | null) => void;
	languageSwitch: ReactNode;
	menuActionsRef: (node: HTMLDivElement | null) => void;
	onOpenPalette: () => void;
	overflowTriggerRef: RefObject<HTMLButtonElement | null>;
	pathname: string;
	phone: boolean;
	previousPage: string | undefined;
	settingsOpen: boolean;
	tenantLabel: string;
	workspaceWorkbench: boolean;
}) {
	const chat = pathname === "/chat" && !settingsOpen;
	const workspaceReturn = useRouterState({
		select: ({ location }) => workspaceTemplateReturnHref(location),
	});
	// Normal phone Settings pages step back to the Settings menu first.
	const backToSettings =
		phone && pathname !== "/account/settings" && !workspaceReturn;
	return (
		<header
			data-chat-header={chat || undefined}
			className="topbar"
			data-settings-header={settingsOpen || undefined}
			data-workspace-header={workspaceWorkbench || undefined}
		>
			{settingsOpen ? (
				<SettingsBack
					href={
						backToSettings
							? "/account/settings"
							: (workspaceReturn ?? previousPage)
					}
					label={
						backToSettings
							? germanCopy("Back to Settings", "Zurück zu den Einstellungen")
							: germanCopy("Back to Tedix", "Zurück zu Tedix")
					}
				/>
			) : workspaceWorkbench ? (
				<Link
					aria-label={OS_COPY.workspace.allWorkspaces}
					className={buttonVariants({
						size: "icon",
						variant: "ghost",
						className: "shrink-0 sm:hidden",
					})}
					data-workspaces-back-link=""
					to="/workspaces"
				>
					<ArrowLeft size={16} />
				</Link>
			) : (
				<MobileNavigationTrigger />
			)}
			<div
				// Without the menu button the name needs the chat's own inset.
				className={`topbar-context ${isPoppedOutWindow() ? "max-md:pl-3" : ""}`}
				aria-label={germanCopy("Current route", "Aktuelle Seite")}
			>
				{workspaceWorkbench || chat ? (
					<>
						<div
							ref={breadcrumbsRef}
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
				{phone ? null : languageSwitch}
				{settingsOpen || isPoppedOutWindow() ? null : (
					<PhotoCapture phone={phone} />
				)}
				{!phone || workspaceWorkbench ? (
					<div
						ref={actionsRef}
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
				{!(chat && (phone || isPoppedOutWindow())) && (
					<div
						className={
							workspaceWorkbench ? "contents max-sm:hidden" : "contents"
						}
					>
						<TopbarSearch
							onOpenPalette={onOpenPalette}
							settingsOpen={settingsOpen}
						/>
					</div>
				)}
				{workspaceWorkbench ? (
					<div className="max-sm:hidden">
						<TransportStatus />
					</div>
				) : phone ? (
					<>
						<DropdownMenuTrigger
							render={
								<Button
									ref={overflowTriggerRef}
									aria-label={germanCopy("More options", "Weitere Optionen")}
									size="icon"
									variant="ghost"
								>
									{chat ? (
										<DotsThreeVertical size={20} />
									) : (
										<DotsThree size={20} />
									)}
								</Button>
							}
						/>
						<DropdownMenuContent align="end">
							{languageSwitch}
							{chat && !isPoppedOutWindow() && (
								<DropdownMenuItem onClick={onOpenPalette}>
									<MagnifyingGlass aria-hidden />
									{germanCopy("Search", "Suchen")}
								</DropdownMenuItem>
							)}
							<div ref={actionsRef} className="flex flex-col" />
							<div ref={menuActionsRef} className="flex flex-col" />
							<SampleDataBadge />
							<TransportStatus />
						</DropdownMenuContent>
					</>
				) : (
					<TransportStatus />
				)}
			</div>
		</header>
	);
}

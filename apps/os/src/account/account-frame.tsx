import {
	ArrowLeft,
	Buildings,
	CaretDown,
	PlugsConnected,
	SignOut,
	UserCircle,
	type Icon,
} from "@phosphor-icons/react";
import type { CSSProperties, ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import { PageShell } from "@/components/kumo/page-shell";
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
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { signOut as leaveTedix } from "@/lib/sign-out-cleanup";
import { useBackInApp } from "@/lib/use-back-in-app";
import { OS_LOGOUT_PATH } from "@/shared/session-status";
import { TedixBrandMark } from "@/shared/tedix-brand";

type AccountPage = { path: string; label: string; icon: Icon };

export const ACCOUNT_PAGES: readonly AccountPage[] = [
	{ path: "/account/organizations", label: "Organizations", icon: Buildings },
	{ path: "/account/profile", label: "Profile", icon: UserCircle },
	{
		path: "/account/authorizations",
		label: "Connected applications",
		icon: PlugsConnected,
	},
];

/**
 * Account pages (organizations, profile, connected applications) share the
 * settings layout: a section menu on the left and one page panel. They live
 * outside any organization, so this frame needs no tenant context.
 */
export function AccountFrame({
	activePath,
	email,
	signOut,
	title,
	description,
	actions,
	children,
}: {
	activePath: string;
	email?: string | null;
	/** False on the local evaluation lane, which has no account to sign out of. */
	signOut: boolean;
	title: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	children: ReactNode;
}) {
	return (
		<SidebarProvider
			contained
			collapsible="offcanvas"
			mobileBreakpoint={820}
			className="h-[var(--viewport-tedix-height)] min-h-0 bg-kumo-base [--sidebar-bg:var(--color-kumo-base)]"
			style={{ "--sidebar-width": "232px" } as CSSProperties}
		>
			<Sidebar aria-label="Account menu">
				<SidebarHeader className="gap-2 border-b">
					<TedixBrandMark />
					<span className="font-semibold text-kumo-strong type-tedix-control">
						Your account
					</span>
				</SidebarHeader>
				<SidebarContent>
					<nav aria-label="Account sections">
						<SidebarGroup>
							<SidebarGroupLabel>Account</SidebarGroupLabel>
							<SidebarMenu>
								{ACCOUNT_PAGES.map((page) => (
									<SidebarMenuItem key={page.path} itemId={page.path}>
										<SidebarMenuButton
											active={page.path === activePath}
											aria-current={
												page.path === activePath ? "page" : undefined
											}
											href={page.path}
											icon={page.icon}
										>
											{page.label}
										</SidebarMenuButton>
									</SidebarMenuItem>
								))}
							</SidebarMenu>
						</SidebarGroup>
					</nav>
				</SidebarContent>
				{email || signOut ? (
					<SidebarFooter className="h-auto flex-col items-stretch gap-1 border-t py-2">
						{email ? (
							<Text
								role="caption"
								tone="secondary"
								truncate
								className="px-2"
								title={email}
							>
								{email}
							</Text>
						) : null}
						{signOut ? (
							<Button
								render={<a href={OS_LOGOUT_PATH} />}
								onClick={(event) => void leaveTedix(event)}
								size="sm"
								variant="ghost"
								className="justify-start"
								icon={<SignOut size={15} aria-hidden="true" />}
							>
								Sign out
							</Button>
						) : null}
					</SidebarFooter>
				) : null}
			</Sidebar>
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				<AccountMenuTrigger
					label={ACCOUNT_PAGES.find((page) => page.path === activePath)?.label}
				/>
				<PageShell
					width="md"
					title={title}
					description={description}
					actions={actions}
				>
					{children}
				</PageShell>
			</div>
		</SidebarProvider>
	);
}

/** These pages have no Tedix menu around them, so a phone needs a way back. */
function AccountBack() {
	const back = useBackInApp();
	if (!back) return null;
	return (
		<Button aria-label="Back" onClick={back} size="icon-sm" variant="ghost">
			<ArrowLeft aria-hidden size={18} />
		</Button>
	);
}

/** Phone row that opens the account menu and names the current page. */
function AccountMenuTrigger({ label }: { label: string | undefined }) {
	const { isMobile, openMobile, toggleSidebar } = useSidebar();
	if (!isMobile) return null;
	return (
		<div className="flex shrink-0 items-center gap-1 border-b border-kumo-hairline bg-kumo-base px-2 py-1">
			<AccountBack />
			<Button
				aria-expanded={openMobile}
				className="min-h-11 min-w-0 flex-1 justify-start gap-2"
				onClick={toggleSidebar}
				variant="ghost"
			>
				<TedixBrandMark />
				<span className="truncate">{label ?? "Your account"}</span>
				<CaretDown aria-hidden className="ml-auto size-4" size={16} />
			</Button>
		</div>
	);
}

/**
 * Focused full-page panel for single-step account flows (first-run naming,
 * creating another organization) that have no section menu.
 */
export function AccountFocusPanel({
	title,
	description,
	isPending = false,
	children,
}: {
	title?: ReactNode;
	description?: ReactNode;
	isPending?: boolean;
	children: ReactNode;
}) {
	return (
		<main className="grid min-h-[var(--viewport-tedix-height)] items-start justify-items-center bg-kumo-recessed px-5 py-[clamp(24px,5vw,56px)] max-md:p-0">
			<Surface
				tier="panel"
				className="w-full max-w-140 max-md:min-h-dvh max-md:rounded-none max-md:border-0"
			>
				<PageShell
					title={title}
					description={description}
					above={<TedixBrandMark />}
					isPending={isPending}
					aria-busy={isPending || undefined}
					className="gap-4 px-5 py-5 sm:px-8 sm:py-8"
				>
					{children}
				</PageShell>
			</Surface>
		</main>
	);
}

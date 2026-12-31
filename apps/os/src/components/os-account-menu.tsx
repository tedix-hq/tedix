import { germanCopy } from "@/shared/os-copy-de";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	Coins,
	GearSix,
	Desktop,
	SignOut,
	UserCircle,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/kumo/avatar";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	SidebarMenu,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarTrigger,
	useSidebar,
} from "@/components/kumo/sidebar";
import { Meter } from "@/components/kumo/meter";
import { allowanceUsage, availableCredits } from "@/lib/billing-credits";
import { formatCredits } from "@/lib/format";
import { isLocalSession } from "@/lib/local-inference";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import type { OsIdentity } from "@/lib/use-os-identity";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { OS_COPY } from "@/shared/os-copy";
import { canAccessAdminSection } from "@/components/admin-layout";
import { OS_LOGOUT_PATH } from "@/shared/session-status";
import { signOut } from "@/lib/sign-out-cleanup";
import { useSmallImage } from "@/shared/hosted-image";

/** The room the desktop app keeps free above the account row, in pixels. */
function roomAboveAccountRow(): number {
	const footer = document.querySelector(
		'[data-sidebar="sidebar"]:not([data-mobile]) [data-sidebar="footer"]',
	);
	if (!footer) return 0;
	const room = Number.parseFloat(getComputedStyle(footer).paddingTop) || 0;
	// The footer's own 8px padding is not room for a button.
	return room >= 24 ? room : 0;
}

export function OsAccountMenu({ identity }: { identity: OsIdentity }) {
	const { isMobile, state } = useSidebar();
	// The desktop update button is a native view above the rail.
	const opensBesideRail = !isMobile && state === "collapsed";
	// With the wide sidebar the menu opens upwards, so it has to end above
	// the room the app keeps over the account row for that button.
	const [roomAbove, setRoomAbove] = useState(0);
	const context = useOsOperationalContext();
	const canManageSettings = context.data?.authority
		? canAccessAdminSection(context.data.authority)
		: false;
	const canManageBilling =
		!isLocalSession() &&
		(context.data?.authority.permissions.includes("billing:manage") ?? false);
	// The bill adds up every stored file, so it is not read on each page load,
	// only once someone reaches for the menu.
	const [reached, setReached] = useState(false);
	const overview = useQuery({
		...billingOverviewQueryOptions(),
		enabled: canManageBilling && reached,
		// Only the open menu shows this, so each opening reads again, not a timer.
		staleTime: 300_000,
	});
	const balance = canManageBilling ? overview.data : undefined;
	const usage = balance ? allowanceUsage(balance.credits) : null;
	const UsageIcon = SURFACE_ICONS.compute;
	const avatarImage = useSmallImage(identity.avatarUrl);
	const avatar = (
		<Avatar className="size-5 shrink-0">
			{avatarImage.src ? (
				<AvatarImage
					key={avatarImage.src}
					src={avatarImage.src}
					alt=""
					onLoadingStatusChange={(status) => {
						if (status === "error") avatarImage.onError();
					}}
				/>
			) : null}
			<AvatarFallback className="font-semibold uppercase">
				{identity.name[0] || "T"}
			</AvatarFallback>
		</Avatar>
	);

	return (
		<SidebarMenu aria-label={germanCopy("Account", "Konto")} className="w-full">
			<SidebarMenuItem className="relative flex flex-col gap-1">
				<DropdownMenu
					onOpenChange={(open) => {
						if (!open) return;
						setReached(true);
						setRoomAbove(roomAboveAccountRow());
						// A chat a minute ago already used credits: show them now. A read
						// started on the way to the menu is recent enough.
						if (canManageBilling)
							void overview.refetch({ cancelRefetch: false });
					}}
				>
					<DropdownMenuTrigger
						render={
							<SidebarMenuButton
								aria-label={
									state === "collapsed"
										? `${identity.name}, ${germanCopy("Account menu", "Kontomenü")}`
										: undefined
								}
								tooltip={germanCopy("Account", "Konto")}
								className="pr-14 font-medium! data-[popup-open]:bg-kumo-tint"
								onPointerEnter={() => setReached(true)}
								onFocus={() => setReached(true)}
								icon={
									<span
										aria-hidden="true"
										className="flex size-4 shrink-0 items-center justify-center"
									>
										{avatar}
									</span>
								}
							>
								{identity.name}
								<span className="sr-only">
									, {germanCopy("Account menu", "Kontomenü")}
								</span>
							</SidebarMenuButton>
						}
					/>
					<DropdownMenuContent
						side={opensBesideRail ? "right" : "top"}
						align={opensBesideRail ? "end" : "start"}
						sideOffset={opensBesideRail ? undefined : 8 + roomAbove}
						collisionPadding={8}
						className="w-(--anchor-width) min-w-60 max-w-[calc(100vw-1rem)] p-0 outline-none! [&_[role=menuitem]]:px-3 [&_[role=menuitem]>svg]:mr-0 [&_[role=menuitem]>svg]:size-4"
					>
						<DropdownMenuGroup>
							<DropdownMenuLabel className="flex items-center gap-2 px-3 py-2">
								<span className="flex size-4 shrink-0 items-center justify-center">
									{avatar}
								</span>
								<div className="min-w-0">
									<div className="truncate text-kumo-default type-tedix-label">
										{identity.name}
									</div>
									<div className="truncate text-kumo-subtle type-tedix-caption font-normal">
										{identity.email}
									</div>
								</div>
							</DropdownMenuLabel>
							{!isLocalSession() && (
								<DropdownMenuLinkItem
									closeOnClick
									render={
										<OsRouterLink
											to="/$page/{-$section}"
											params={{ page: "usage", section: undefined }}
										/>
									}
									icon={
										<span className="flex size-4 shrink-0 items-center justify-center">
											<UsageIcon size={16} />
										</span>
									}
								>
									{OS_COPY.navigation.usage}
									{usage && balance ? (
										<span
											className="ml-auto w-32 shrink-0"
											data-credit-percent={usage.percent}
										>
											<Meter
												label={`${formatCredits(availableCredits(balance.credits))} left`}
												showValue={false}
												value={usage.percent}
												getAriaValueText={() => `${usage.label} used`}
												className="gap-1 tabular-nums [&>div:first-child]:justify-end"
												trackClassName="h-1"
											/>
										</span>
									) : null}
								</DropdownMenuLinkItem>
							)}
							{canManageBilling ? (
								<DropdownMenuLinkItem
									closeOnClick
									render={<OsRouterLink to="/admin/billing" />}
									icon={Coins}
								>
									{OS_COPY.navigation.billing}
								</DropdownMenuLinkItem>
							) : null}
						</DropdownMenuGroup>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>
							{canManageSettings ? (
								<DropdownMenuLinkItem
									closeOnClick
									render={
										<OsRouterLink
											to="/account/settings/$section"
											params={{ section: "workspace" }}
										/>
									}
									icon={GearSix}
								>
									{OS_COPY.navigation.settings}
								</DropdownMenuLinkItem>
							) : null}
							<DropdownMenuLinkItem
								closeOnClick
								render={<OsRouterLink to="/account/settings" />}
								icon={UserCircle}
							>
								{OS_COPY.navigation.personalSettings}
							</DropdownMenuLinkItem>
							<DropdownMenuLinkItem
								closeOnClick
								render={<OsRouterLink to="/install" />}
								icon={Desktop}
							>
								{OS_COPY.navigation.install}
							</DropdownMenuLinkItem>
						</DropdownMenuGroup>
						<DropdownMenuSeparator />
						<DropdownMenuLinkItem
							closeOnClick
							href={OS_LOGOUT_PATH}
							icon={SignOut}
							onClick={(event) => void signOut(event)}
						>
							{OS_COPY.navigation.signOut}
						</DropdownMenuLinkItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<SidebarTrigger
					aria-label={
						state === "collapsed"
							? germanCopy("Expand sidebar", "Seitenleiste ausklappen")
							: germanCopy("Collapse sidebar", "Seitenleiste einklappen")
					}
					title={
						state === "collapsed"
							? germanCopy("Expand sidebar", "Seitenleiste ausklappen")
							: germanCopy("Collapse sidebar", "Seitenleiste einklappen")
					}
					// Kumo's own trigger: 34px with its animated panel icon, inset
					// 1px inside the 36px account row so both share a centre line.
					// Phones and touch keep the 44px target the row grows to there.
					className="absolute top-px right-px size-8.5 shrink-0 rounded-lg max-sm:top-0 max-sm:right-0 max-sm:size-11 coarse:top-0 coarse:right-0 coarse:size-11 group-data-[state=collapsed]/sidebar:static group-data-[state=collapsed]/sidebar:self-center"
				/>
			</SidebarMenuItem>
		</SidebarMenu>
	);
}

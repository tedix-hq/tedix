import { Loader } from "@/components/kumo/loader";
import type { ReactElement, ReactNode } from "react";
import { CaretUpDown, GearSix, Plus } from "@phosphor-icons/react";
import type {
	DirectorySurface,
	DirectoryWorkspaceRecord,
} from "@tedix/api-contract/contracts/directory";
import {
	buildSurfaceSwitchUrl,
	findWorkspaceSurface,
	useSurfaceSwitch,
} from "@/lib/workspace-switcher";
import { canAccessAdminSection } from "@/components/admin-layout";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuEmpty,
	DropdownMenuFilterInput,
	DropdownMenuFilterProvider,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuLinkItem,
	DropdownMenuList,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { EntityAvatar } from "@/shared/entity-avatar";
import { useOsWorkspaceDirectory } from "@/components/os-organization-identity";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** Above this many organizations the menu gets a search field. */
const SEARCH_AFTER = 6;

/**
 * Tenant-chrome organization switcher. The authenticated directory owns
 * membership, provisioning, and every destination URL; this component only
 * presents those records and initiates full-page session handoffs.
 */
export function OsWorkspaceSwitcher({ children }: { children?: ReactNode }) {
	const { tenant, ...directory } = useOsWorkspaceDirectory();
	const surfaceSwitch = useSurfaceSwitch({});
	const authority = useOsOperationalContext().data?.authority;

	if (tenant.kind !== "tenant") return children;

	return (
		<OrganizationSwitcherMenu
			createLink={<a href="/account/onboarding?new=1" />}
			currentSlug={tenant.slug}
			isError={directory.query.isError}
			isLoading={directory.query.isLoading}
			onRetry={() => void directory.query.refetch()}
			onSwitch={surfaceSwitch.switchTo}
			switchingTo={surfaceSwitch.switchingTo}
			settingsLink={
				authority && canAccessAdminSection(authority) ? (
					<OsRouterLink to="/admin/organization" />
				) : undefined
			}
			workspaces={directory.workspaces}
		>
			{children}
		</OrganizationSwitcherMenu>
	);
}

/**
 * One compact row per organization, the current one first with a check.
 * Rows open the organization's OS or explain why it isn't available. Owners
 * who can enable OS get a link to the account launcher.
 */
export function OrganizationSwitcherMenu({
	children,
	createLink,
	currentSlug,
	isError,
	isLoading,
	onRetry,
	onSwitch,
	settingsLink,
	switchingTo,
	workspaces,
}: {
	children?: ReactNode;
	createLink?: ReactElement;
	currentSlug: string;
	isError: boolean;
	isLoading: boolean;
	onRetry: () => void;
	onSwitch: (
		workspace: DirectoryWorkspaceRecord,
		surface: DirectorySurface,
	) => unknown;
	settingsLink?: ReactElement;
	switchingTo?: string | null;
	workspaces: readonly DirectoryWorkspaceRecord[];
}) {
	const ordered = [
		...workspaces.filter((workspace) => workspace.org.slug === currentSlug),
		...workspaces.filter((workspace) => workspace.org.slug !== currentSlug),
	];
	const searchable = ordered.length > SEARCH_AFTER;

	const menu = (
		<DropdownMenu>
			<SwitcherTrigger>{children}</SwitcherTrigger>
			<DropdownMenuContent
				align="start"
				className="flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-1 overflow-hidden"
			>
				{searchable ? (
					<DropdownMenuFilterInput
						aria-label="Search organizations"
						clearLabel="Clear organization search"
						placeholder="Search organizations…"
					/>
				) : null}
				<DropdownMenuList className="flex min-h-0 flex-col">
					<DropdownMenuGroup className="max-h-[min(20rem,50dvh)] min-h-0 overflow-y-auto overscroll-contain">
						<DropdownMenuLabel className="text-kumo-subtle type-tedix-caption font-medium">
							Organizations
						</DropdownMenuLabel>
						{isLoading ? (
							<DropdownMenuItem disabled>
								<Loader size="sm" />
								Loading organizations…
							</DropdownMenuItem>
						) : null}
						{isError ? (
							<DropdownMenuItem onClick={onRetry}>
								Retry loading organizations
							</DropdownMenuItem>
						) : null}
						{ordered.map((workspace) => (
							<OrganizationRow
								isCurrent={workspace.org.slug === currentSlug}
								isSwitching={
									switchingTo === `${workspace.org.organizationId}:os`
								}
								isSwitchPending={Boolean(switchingTo)}
								key={workspace.org.organizationId}
								onSwitch={onSwitch}
								workspace={workspace}
							/>
						))}
					</DropdownMenuGroup>
					{settingsLink || createLink ? (
						<DropdownMenuGroup className="shrink-0">
							<DropdownMenuSeparator />
							{settingsLink ? (
								<DropdownMenuLinkItem
									closeOnClick
									icon={GearSix}
									render={settingsLink}
								>
									Organization settings
								</DropdownMenuLinkItem>
							) : null}
							{createLink ? (
								<DropdownMenuLinkItem
									closeOnClick
									icon={Plus}
									render={createLink}
								>
									Create organization
								</DropdownMenuLinkItem>
							) : null}
						</DropdownMenuGroup>
					) : null}
				</DropdownMenuList>
				{searchable ? (
					<DropdownMenuEmpty className="px-2 py-1.5 text-kumo-subtle type-tedix-control">
						No organizations match
					</DropdownMenuEmpty>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);

	return searchable ? (
		<DropdownMenuFilterProvider>{menu}</DropdownMenuFilterProvider>
	) : (
		menu
	);
}

function SwitcherTrigger({ children }: { children?: ReactNode }) {
	return (
		<DropdownMenuTrigger
			render={
				<Button
					aria-label="Switch organization"
					className="flex w-full min-w-0 items-center justify-start gap-2 px-0 group-data-[state=collapsed]/sidebar:justify-center"
					multiline
					size="sm"
					variant="ghost"
				/>
			}
		>
			{children}
			<CaretUpDown
				size={14}
				className="ml-auto shrink-0 group-data-[state=collapsed]/sidebar:hidden"
			/>
		</DropdownMenuTrigger>
	);
}

function OrganizationRow({
	isCurrent,
	isSwitchPending,
	isSwitching,
	onSwitch,
	workspace,
}: {
	isCurrent: boolean;
	isSwitchPending: boolean;
	isSwitching: boolean;
	onSwitch: (
		workspace: DirectoryWorkspaceRecord,
		surface: DirectorySurface,
	) => unknown;
	workspace: DirectoryWorkspaceRecord;
}) {
	const { org } = workspace;
	const unavailable =
		!isCurrent && !buildSurfaceSwitchUrl({ workspace, surface: "os" });
	const osNotSetUp = !findWorkspaceSurface(workspace, "os")?.provisioned;
	const canSetUp =
		unavailable && org.provisionComplete && osNotSetUp && org.canEnableOs;
	let status: string | undefined;
	if (unavailable) {
		if (!org.provisionComplete) {
			status = "Organization still setting up. Try again later.";
		} else if (canSetUp) {
			status = "Tedix OS isn’t set up. Set up in Organizations.";
		} else if (osNotSetUp) {
			status = "Tedix OS isn’t set up. Ask an organization owner.";
		} else {
			status = "Tedix OS can’t open here. Refresh and try again.";
		}
	}

	const content = (
		<>
			<EntityAvatar
				id={org.organizationId}
				image={org.logoUrl}
				name={org.name}
				kind="workspace"
				className="size-5 rounded"
			/>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate" title={org.name}>
					{org.name}
				</span>
				{status ? (
					<span className="text-kumo-subtle type-tedix-caption">{status}</span>
				) : null}
			</span>
			{isSwitching ? (
				<Loader size="sm" aria-label="Switching organization" />
			) : null}
		</>
	);

	if (canSetUp && !isSwitchPending) {
		return (
			<DropdownMenuLinkItem
				data-org-row={org.slug}
				label={org.name}
				render={<a href="/account/organizations" />}
			>
				{content}
			</DropdownMenuLinkItem>
		);
	}

	return (
		<DropdownMenuItem
			aria-current={isCurrent ? "true" : undefined}
			data-org-row={org.slug}
			closeOnClick={false}
			aria-busy={isSwitching || undefined}
			disabled={isSwitchPending || unavailable}
			label={org.name}
			onClick={() => {
				if (!isCurrent) onSwitch(workspace, "os");
			}}
			selected={isCurrent}
		>
			{content}
		</DropdownMenuItem>
	);
}

import type {
	EligibilityBadge,
	EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import { AppChip } from "@/components/app-chip";
import { AppLogo } from "@/components/app-logo";
import {
	appMcpHost,
	BADGE_LABELS,
	badgeTone,
	toolCountLabel,
} from "@/components/apps-page-model";
import { Button } from "@/components/kumo/button";
import { DataTable } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { Link as KumoLink } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import type { InstalledAppRow } from "@/hooks/use-installed-apps";
import { sentenceCase } from "@/lib/format";

function InstalledAppLogo({
	app,
	providerLogoUrl,
}: {
	app: AppListItem;
	providerLogoUrl: string | null;
}) {
	return (
		<AppLogo
			id={app.slug}
			name={app.name}
			logoUrl={app.logoUrl}
			inheritedLogoUrl={app.inheritedLogoUrl}
			providerLogoUrl={providerLogoUrl}
			domain={app.domain}
			decorative
		/>
	);
}

function AppRowMain({
	app,
	eligibility,
}: {
	app: AppListItem;
	eligibility?: { badge: EligibilityBadge; result: EligibilityResult };
}) {
	return (
		<span className="grid min-w-0 gap-1">
			<span className="flex min-w-0 items-center gap-2">
				<Text as="span" truncate>
					{app.name}
				</Text>
				{app.visibility === "disabled" ? (
					<span className="shrink-0 max-sm:sr-only">
						<AppChip tone="blocked">Turned off</AppChip>
					</span>
				) : null}
				{eligibility && eligibility.badge !== "ready" ? (
					<span className="shrink-0 max-sm:hidden">
						<AppChip tone={badgeTone(eligibility.badge)}>
							{sentenceCase(BADGE_LABELS[eligibility.badge])}
						</AppChip>
					</span>
				) : null}
			</span>
			{app.description ? (
				<Text
					as="span"
					role="label"
					tone="secondary"
					truncate
					className="max-sm:hidden"
				>
					{app.description}
				</Text>
			) : null}
		</span>
	);
}

function AccountState({
	connection,
	recovery,
}: {
	connection: InstalledAppRow["connection"];
	recovery: InstalledAppRow["recovery"];
}) {
	return recovery || connection.tone === "neutral" ? (
		<Text as="span" role="label" tone="secondary">
			{recovery?.message ?? connection.label}
		</Text>
	) : (
		<AppChip tone={connection.tone}>{connection.label}</AppChip>
	);
}

/** The items of an installed app's '⋯' menu. */
function AppRowActionItems({
	app,
	onDetails,
}: {
	app: AppListItem;
	onDetails: (check: boolean) => void;
}) {
	return (
		<>
			<DropdownMenuLinkItem href={`/apps/${app.id}`}>Open</DropdownMenuLinkItem>
			<DropdownMenuItem onClick={() => onDetails(true)}>
				Check MCP
			</DropdownMenuItem>
			<DropdownMenuItem
				onClick={async () => {
					try {
						await navigator.clipboard.writeText(appMcpHost(app));
						toast.success("MCP address copied");
					} catch {
						toast.error("Could not copy the MCP address");
					}
				}}
			>
				Copy address
			</DropdownMenuItem>
			<DropdownMenuItem onClick={() => onDetails(false)}>
				Technical details
			</DropdownMenuItem>
		</>
	);
}

function AppRecoveryButton({
	app,
	recovery,
}: {
	app: AppListItem;
	recovery: NonNullable<InstalledAppRow["recovery"]>;
}) {
	return (
		<Button
			size="sm"
			variant="outline"
			role="link"
			aria-label={`${recovery.label} for ${app.name}`}
			render={
				<KumoLink
					variant="plain"
					className="text-kumo-default!"
					href={recovery.href}
				/>
			}
		>
			{recovery.label}
		</Button>
	);
}

export function AppsTable({
	rows,
	eligibilityByAppId,
	onDetails,
}: {
	rows: readonly InstalledAppRow[];
	eligibilityByAppId: Record<
		string,
		{ badge: EligibilityBadge; result: EligibilityResult }
	>;
	onDetails: (
		app: AppListItem,
		check: boolean,
		trigger: HTMLElement | null,
	) => void;
}) {
	// A menu item is gone once the menu closes; the dialog then returns focus
	// to the element that was focused before it opened.
	const openDetails = (app: AppListItem, check: boolean) =>
		onDetails(app, check, null);
	return (
		<DataTable
			data={[...rows]}
			rowKey={(row) => row.app.id}
			scrollLabel="Installed apps"
			columns={[
				{
					header: "App",
					cellClassName: "whitespace-normal",
					accessor: ({ app, providerLogoUrl }) => (
						<KumoLink
							href={`/apps/${app.id}`}
							variant="record"
							className="flex min-w-0 items-center gap-3!"
						>
							<span className="shrink-0">
								<InstalledAppLogo app={app} providerLogoUrl={providerLogoUrl} />
							</span>
							<AppRowMain app={app} eligibility={eligibilityByAppId[app.id]} />
						</KumoLink>
					),
				},
				{
					header: "Account",
					width: "13rem",
					cellClassName: "whitespace-normal",
					accessor: ({ app, connection, recovery }) => (
						<span className="flex flex-wrap items-center gap-2">
							<AccountState connection={connection} recovery={recovery} />
							{recovery != null ? (
								<AppRecoveryButton app={app} recovery={recovery} />
							) : null}
						</span>
					),
				},
				{
					header: "Tools",
					width: "10rem",
					cellClassName: "whitespace-normal text-kumo-subtle",
					accessor: ({ app }) => {
						if (app.openApiToolSourceAppId)
							return (
								<KumoLink href={`/apps/${app.openApiToolSourceAppId}/tools`}>
									Imported tools
								</KumoLink>
							);
						if (app.noSignIn)
							return (
								<KumoLink href={`/apps/${app.id}/tools`}>
									View live tools
								</KumoLink>
							);
						const eligibility = eligibilityByAppId[app.id];
						return eligibility
							? toolCountLabel(eligibility.result)
							: "Unavailable";
					},
				},
			]}
			rowActions={({ app }) => (
				<AppRowActionItems
					app={app}
					onDetails={(check) => openDetails(app, check)}
				/>
			)}
			rowActionsLabel={({ app }) => `Actions for ${app.name}`}
			collectionItem={({ app, connection, recovery, providerLogoUrl }) => (
				<li data-app-row="" className="flex min-w-0 items-center">
					<KumoLink
						variant="collection"
						href={`/apps/${app.id}`}
						aria-label={`${app.name}, ${recovery?.message ?? connection.label}`}
						className="flex min-h-16 w-full min-w-0 flex-1 items-center gap-3! py-3 ps-4 pe-2"
					>
						<span className="shrink-0">
							<InstalledAppLogo app={app} providerLogoUrl={providerLogoUrl} />
						</span>
						<span className="grid min-w-0 flex-1 gap-1">
							<Text as="span" className="wrap-anywhere">
								{app.name}
							</Text>
							<span className="flex min-w-0 flex-wrap items-center gap-2">
								<AccountState connection={connection} recovery={recovery} />
							</span>
						</span>
					</KumoLink>
					<span className="flex shrink-0 items-center gap-1 pe-2">
						{recovery != null ? (
							<AppRecoveryButton app={app} recovery={recovery} />
						) : null}
						<RowActionsMenu label={`Actions for ${app.name}`}>
							<AppRowActionItems
								app={app}
								onDetails={(check) => openDetails(app, check)}
							/>
						</RowActionsMenu>
					</span>
				</li>
			)}
			collectionLabel="Installed apps"
		/>
	);
}

import { Globe } from "@phosphor-icons/react";
import type { SiteSummarySchema } from "@tedix/api-contract/contracts/sites";
import type * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuLinkItem } from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { parseSiteUrl } from "@/lib/site-url";
import { absoluteTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";

type SiteSummary = z.infer<typeof SiteSummarySchema>;

function SiteIdentity({ site }: { site: SiteSummary }) {
	const siteUrl = parseSiteUrl(site.url);
	return (
		<div className="flex min-w-0 items-start gap-3">
			<span className="flex h-lh shrink-0 items-center text-kumo-subtle">
				<Globe size={20} aria-hidden />
			</span>
			<div className="min-w-0">
				<div className="flex flex-wrap items-center gap-2">
					<Link
						href={`/sites/${encodeURIComponent(site.id)}`}
						variant="record"
						className="wrap-anywhere type-tedix-body"
					>
						{site.name}
					</Link>
					{site.type === "docs" ? <Badge variant="outline">Docs</Badge> : null}
				</div>
				{siteUrl ? (
					<Link
						href={siteUrl.href}
						target="_blank"
						rel="noreferrer"
						variant="record"
						className="wrap-anywhere text-kumo-subtle type-tedix-control"
					>
						{siteUrl.host} <Link.ExternalIcon />
					</Link>
				) : (
					<span className="wrap-anywhere text-kumo-subtle type-tedix-control">
						{site.url}
					</span>
				)}
			</div>
		</div>
	);
}

/** Most sites are active, so only the other states carry a pill. */
function SiteStatus({ site }: { site: SiteSummary }) {
	if (site.status === "active")
		return <span className="text-kumo-subtle">Active</span>;
	if (site.status === "paused")
		return <Badge variant="outline">Archived</Badge>;
	return <Badge variant="warning">Setting up</Badge>;
}

function SiteLastChanged({ site }: { site: SiteSummary }) {
	if (!site.changedAt) return null;
	const changedAt = normalizeD1Timestamp(site.changedAt);
	return (
		<time dateTime={changedAt} title={absoluteTime(changedAt)}>
			{relativeTime(changedAt)}
		</time>
	);
}

function siteRowActions(site: SiteSummary) {
	const siteUrl = parseSiteUrl(site.url);
	if (!siteUrl && !site.editorUrl) return null;
	return (
		<>
			{siteUrl ? (
				<DropdownMenuLinkItem
					href={siteUrl.href}
					target="_blank"
					rel="noopener noreferrer"
				>
					Open site
				</DropdownMenuLinkItem>
			) : null}
			{site.editorUrl ? (
				<DropdownMenuLinkItem
					href={site.editorUrl}
					target="_blank"
					rel="noopener noreferrer"
				>
					Open editor
				</DropdownMenuLinkItem>
			) : null}
		</>
	);
}

const siteColumns: TableColumn<SiteSummary>[] = [
	{ header: "Site", accessor: (site) => <SiteIdentity site={site} /> },
	{ header: "Status", accessor: (site) => <SiteStatus site={site} /> },
	{
		header: "Last changed",
		align: "right",
		cellClassName: "text-kumo-subtle",
		accessor: (site) => <SiteLastChanged site={site} />,
	},
];

export function SitesTable({
	sites,
	filtered,
	isLoading,
	emptyMessage,
}: {
	sites: SiteSummary[];
	filtered: boolean;
	isLoading: boolean;
	emptyMessage: string;
}) {
	return (
		<DataTable
			data={sites}
			columns={siteColumns}
			rowKey="id"
			scrollLabel="Sites"
			isLoading={isLoading}
			emptyTitle={filtered ? "No matching sites" : "No sites yet"}
			emptyMessage={
				filtered ? "Try another name, domain or status." : emptyMessage
			}
			rowActions={siteRowActions}
			rowActionsLabel={(site) => `More actions for ${site.name}`}
			collectionItem={(site) => {
				const actions = siteRowActions(site);
				return (
					<li className="flex items-start gap-2 p-3">
						<div className="grid min-w-0 flex-1 gap-2">
							<SiteIdentity site={site} />
							<div className="flex flex-wrap items-center gap-2 ps-8 type-tedix-caption text-kumo-subtle">
								<SiteStatus site={site} />
								<SiteLastChanged site={site} />
							</div>
						</div>
						{actions ? (
							<RowActionsMenu label={`More actions for ${site.name}`}>
								{actions}
							</RowActionsMenu>
						) : null}
					</li>
				);
			}}
		/>
	);
}

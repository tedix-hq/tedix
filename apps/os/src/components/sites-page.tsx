import { Info, Plus } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import { SiteCreatePanel } from "@/components/site-create-panel";
import { SiteDeleteStatus } from "@/components/site-delete-status";
import {
	SiteHealthAlerts,
	SiteHealthMenu,
} from "@/components/site-reconciliation";
import { StatusFilters } from "./status-filters";
import { SitesTable } from "@/components/sites-table";
import { useOsFormattingPreferences } from "@/lib/format";
import { getOsSurface } from "@/lib/os-surfaces";
import { sitesQueryOptions } from "@/lib/query-options/sites";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";

declare const __OS_FIXTURE_API__: boolean;

export function SitesPage() {
	useOsFormattingPreferences();
	const surface = getOsSurface("sites");
	const operationalContext = useOsOperationalContext();
	const canCreateCmsSite =
		resolveOsTenant(window.location.hostname).kind === "local" ||
		(operationalContext.data?.authority.permissions.includes(
			"settings:manage",
		) ??
			false);
	const sites = useQuery(sitesQueryOptions());
	const [createOpen, setCreateOpen] = useState(false);
	const [siteSearch, setSiteSearch] = useState("");
	const [status, setStatus] = useState("All");
	const term = siteSearch.trim().toLowerCase();
	const allSites = sites.data?.sites ?? [];
	const matches = allSites.filter((site) =>
		[site.name, site.url, site.customDomain].some((value) =>
			value?.toLowerCase().includes(term),
		),
	);
	const groups = new Map([
		["Active", matches.filter((site) => site.status === "active")],
		["Setting up", matches.filter((site) => site.status === "provisioning")],
		["Archived", matches.filter((site) => site.status === "paused")],
	]);
	const visible = status === "All" ? matches : (groups.get(status) ?? []);

	return (
		<PageShell
			title={surface.label}
			description={
				__OS_FIXTURE_API__
					? "You can’t create or publish a website in this sample."
					: surface.description
			}
			actions={
				canCreateCmsSite ? (
					<>
						<Button
							onClick={() => setCreateOpen((open) => !open)}
							aria-expanded={createOpen}
							aria-controls="create-cms-site"
						>
							{__OS_FIXTURE_API__ ? <Info size={16} /> : <Plus size={16} />}
							{__OS_FIXTURE_API__ ? "Sample limits" : "New site"}
						</Button>
						<SiteHealthMenu />
					</>
				) : undefined
			}
		>
			<ListLayout
				toolbar={
					<>
						{allSites.length > 0 && (
							<StatusFilters
								label="Site status"
								value={status}
								onChange={setStatus}
								total={matches.length}
								groups={groups}
							/>
						)}
						<SearchInput
							aria-label="Search sites"
							placeholder="Search by site or domain"
							value={siteSearch}
							onChange={(event) => setSiteSearch(event.target.value)}
							containerClassName="w-full lg:w-72 lg:shrink-0"
						/>
					</>
				}
			>
				{__OS_FIXTURE_API__ ? (
					canCreateCmsSite && createOpen ? (
						<Alert
							id="create-cms-site"
							variant="info"
							role="status"
							title="Site creation is unavailable in the local sample"
							description="This sample can’t create or publish websites, import documentation from GitHub, or connect domains."
						/>
					) : null
				) : (
					<SiteCreatePanel
						open={canCreateCmsSite && createOpen}
						onClose={() => setCreateOpen(false)}
						cmsSiteQuota={sites.data?.cmsSiteQuota}
					/>
				)}

				{sites.data?.versionAlerts?.length ? (
					<Alert>
						<AlertDescription>
							{sites.data.versionAlerts.map((alert, index) => (
								<span key={`${alert.workItemId}:${index}`}>
									{index ? "; " : ""}
									<Link
										to="/work/items/$workItemId"
										params={{ workItemId: alert.workItemId }}
									>
										{alert.message}
									</Link>
								</span>
							))}
						</AlertDescription>
					</Alert>
				) : null}
				{sites.data ? <SiteHealthAlerts /> : null}
				{sites.isError ? (
					<LoadError
						title="Sites are unavailable"
						error={sites.error}
						onRetry={() => void sites.refetch()}
						retrying={sites.isFetching}
					/>
				) : null}
				{!sites.isError || sites.data ? (
					<SitesTable
						sites={visible}
						filtered={allSites.length > 0}
						isLoading={sites.isPending}
						emptyMessage={
							__OS_FIXTURE_API__
								? "No sites are included in this sample."
								: canCreateCmsSite
									? "Choose New site to start publishing."
									: "Ask an organization admin to add a site."
						}
					/>
				) : null}
			</ListLayout>
			<SiteDeleteStatus />
		</PageShell>
	);
}

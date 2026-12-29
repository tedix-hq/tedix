import { Plus } from "@phosphor-icons/react";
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

	return (
		<PageShell
			width="full"
			title={surface.label}
			description={surface.description}
			actions={canCreateCmsSite ? <SiteHealthMenu /> : undefined}
		>
			<ListLayout
				toolbar={
					<>
						<SearchInput
							aria-label="Search sites"
							placeholder="Search by site or domain"
							value={siteSearch}
							onChange={(event) => setSiteSearch(event.target.value)}
							containerClassName="w-full lg:w-72 lg:shrink-0"
						/>
						{canCreateCmsSite ? (
							<Button
								onClick={() => setCreateOpen((open) => !open)}
								aria-expanded={createOpen}
								aria-controls="create-cms-site"
								className="self-start"
							>
								<Plus size={16} />
								New site
							</Button>
						) : null}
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
						sites={sites.data?.sites ?? []}
						search={siteSearch}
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

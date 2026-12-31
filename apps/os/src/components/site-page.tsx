import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { REVIEWABLE_DOCS_CHANGE_STATUSES } from "@/components/docs-change-review";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { PageBack, PageSection, SectionTitle } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { SiteAgentReadiness } from "@/components/site-agent-readiness";
import { SiteDocsProposals } from "@/components/site-docs-proposals";
import { CmsDomainManager } from "@/components/site-domain";
import { SiteAddress, SiteSummary } from "@/components/site-metadata";
import { SiteRecentChanges } from "@/components/site-recent-changes";
import { SiteSearchConsole } from "@/components/site-search-console";
import { SiteSettings } from "@/components/site-settings";
import { SiteSitemapsIndexing } from "@/components/site-sitemaps-indexing";
import { SiteVersions } from "@/components/site-versions";
import { useSiteDocsWorkspace } from "@/components/use-site-docs-workspace";
import { useOsFormattingPreferences } from "@/lib/format";
import {
	siteRecoveryManifestQueryOptions,
	sitesQueryOptions,
} from "@/lib/query-options/sites";
import { parseSiteUrl } from "@/lib/site-url";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";

export function SitePage({ siteId }: { siteId: string }) {
	useOsFormattingPreferences();
	const sites = useQuery(sitesQueryOptions());
	const site = sites.data?.sites.find((item) => item.id === siteId);
	const authority = useOsOperationalContext();
	const canManage =
		resolveOsTenant(window.location.hostname).kind === "local" ||
		(authority.data?.authority.permissions.includes("settings:manage") ??
			false);
	const history = useQuery({
		...siteRecoveryManifestQueryOptions(siteId),
		enabled: !!site,
	});
	const docsWorkspace = useSiteDocsWorkspace(siteId, site?.type === "docs");
	const { docs } = docsWorkspace;
	const back = <PageBack render={<Link to="/sites" />}>All sites</PageBack>;
	if (!site)
		return (
			<DetailLayout
				back={back}
				title="Site"
				isPending={sites.isPending}
				error={
					sites.isError ? (
						<LoadError
							title="Site is unavailable"
							error={sites.error}
							retrying={sites.isFetching}
							onRetry={() => void sites.refetch()}
						/>
					) : undefined
				}
			>
				{sites.isSuccess ? (
					<Empty
						title="Site not found"
						description="Go back to All sites to choose another site."
					/>
				) : null}
			</DetailLayout>
		);
	const siteUrl = parseSiteUrl(site.url);
	const siteHost = siteUrl?.host || site.url;
	const proposals = (docs.data?.changes ?? []).filter((change) =>
		REVIEWABLE_DOCS_CHANGE_STATUSES.includes(change.status),
	);
	const publication =
		site.type === "docs"
			? docs.data?.releases.find(
					(release) => release.buildId === site.activeRevisionId,
				)?.createdAt
			: history.data?.recoveryPoints.find(
					(point) => point.id === site.activeRevisionId,
				)?.createdAt;
	return (
		<Tabs defaultValue="overview" className="font-normal">
			<DetailLayout
				back={back}
				title={site.name}
				status={
					site.status !== "active" ? (
						<Badge variant="warning">
							{site.status === "paused" ? "Archived" : "Setting up"}
						</Badge>
					) : undefined
				}
				actions={
					<>
						{siteUrl ? (
							<Button
								variant={site.editorUrl ? "outline" : undefined}
								onClick={() =>
									window.open(siteUrl.href, "_blank", "noopener,noreferrer")
								}
							>
								Visit site
							</Button>
						) : null}
						{site.editorUrl ? (
							<Button
								nativeButton={false}
								render={
									<a
										href={site.editorUrl}
										target="_blank"
										rel="noopener noreferrer"
									/>
								}
							>
								Open editor
							</Button>
						) : null}
					</>
				}
				tabs={
					<TabsList variant="line" aria-label="Site">
						<TabsTrigger value="overview">Overview</TabsTrigger>
						{site.type === "docs" ? (
							<TabsTrigger value="proposals">
								Proposed changes
								{proposals.length ? ` (${proposals.length})` : ""}
							</TabsTrigger>
						) : null}
						<TabsTrigger value="versions">Versions</TabsTrigger>
						<TabsTrigger value="domain">Domain</TabsTrigger>
						<TabsTrigger value="readiness">Agent readiness</TabsTrigger>
						{site.authoringAppId ? (
							<TabsTrigger value="search">Search</TabsTrigger>
						) : null}
						{site.type === "cms" ? (
							<TabsTrigger value="settings">Settings</TabsTrigger>
						) : null}
					</TabsList>
				}
				summaryLabel="Site summary"
				summary={
					<SiteSummary
						site={site}
						siteUrl={siteUrl}
						siteHost={siteHost}
						publication={publication}
					/>
				}
			>
				<TabsContent value="overview">
					<SiteRecentChanges
						history={history}
						siteType={site.type}
						releases={docs.data?.releases}
					/>
				</TabsContent>
				{site.type === "docs" ? (
					<TabsContent value="proposals">
						<SiteDocsProposals
							siteId={siteId}
							docs={docs}
							proposals={proposals}
							canManage={canManage}
						/>
					</TabsContent>
				) : null}
				<TabsContent value="versions">
					<SiteVersions
						history={history}
						workspace={site.type === "docs" ? docsWorkspace : undefined}
						canManage={canManage}
					/>
				</TabsContent>
				<TabsContent value="readiness">
					<SiteAgentReadiness
						key={site.id}
						siteId={site.id}
						url={site.url}
						brand={site.name}
					/>
				</TabsContent>
				<TabsContent value="domain">
					<PageSection>
						<SectionTitle>Domain</SectionTitle>
						{site.type === "cms" &&
						canManage &&
						sites.data?.cmsCustomDomainsEnabled !== undefined &&
						!/(?:^|\.)tedix\.(?:dev|tech)\.?$/i.test(
							site.customDomain ?? "",
						) ? (
							<CmsDomainManager
								siteId={siteId}
								canConnect={sites.data.cmsCustomDomainsEnabled}
								currentAddress={site.status === "active" ? siteHost : undefined}
							/>
						) : (
							<>
								<Text role="body">
									{site.status === "active" ? "Working" : "Site is not live"}
								</Text>
								<SiteAddress url={siteUrl} host={siteHost} />
							</>
						)}
					</PageSection>
				</TabsContent>
				{site.authoringAppId ? (
					<TabsContent value="search">
						<PageSection>
							<SectionTitle>Search Console</SectionTitle>
							<SiteSearchConsole
								appId={site.authoringAppId}
								siteUrl={site.url}
								canManage={canManage}
							/>
							<SiteSitemapsIndexing
								appId={site.authoringAppId}
								siteUrl={site.url}
								canManage={canManage}
							/>
						</PageSection>
					</TabsContent>
				) : null}
				{site.type === "cms" ? (
					<SiteSettings
						siteId={siteId}
						name={site.name}
						slug={site.slug}
						canManage={canManage}
						authority={authority}
					/>
				) : null}
			</DetailLayout>
		</Tabs>
	);
}

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Link as KumoLink } from "@/components/kumo/link";
import { LoadError } from "@/components/kumo/alert";
import {
	Collapsible,
	CollapsibleTrigger,
	CollapsibleContent,
} from "@/components/kumo/collapsible";
import { DropdownMenuLinkItem } from "@/components/kumo/dropdown-menu";
import { Empty } from "@/components/kumo/empty";
import {
	PageBack,
	PageSection,
	Collection,
	SectionTitle,
} from "@/components/kumo/page";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import {
	Tabs,
	TabsList,
	TabsTrigger,
	TabsContent,
} from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { TypedConfirmDialog } from "@/components/typed-confirm-dialog";
import {
	DocsChangeReview,
	REVIEWABLE_DOCS_CHANGE_STATUSES,
} from "@/components/docs-change-review";
import { CmsDomainManager } from "@/components/site-domain";
import { SiteAgentReadiness } from "@/components/site-agent-readiness";
import { SiteSearchConsole } from "@/components/site-search-console";
import { SiteSitemapsIndexing } from "@/components/site-sitemaps-indexing";
import { SiteImportRepository } from "@/components/site-import-repository";
import { storeDeprovisionReceipt } from "@/components/site-delete-status";
import { osApi, osSiteDeprovisionApi } from "@/lib/api";
import { useOsFormattingPreferences, sentenceCase } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { parseSiteUrl } from "@/lib/site-url";
import { absoluteTime, normalizeD1Timestamp } from "@/lib/time";
import {
	sitesQueryOptions,
	siteRecoveryManifestQueryOptions,
	siteDeprovisionPlanQueryOptions,
	siteDeprovisionStatusQueryOptions,
	docsSiteWorkspaceQueryOptions,
} from "@/lib/query-options/sites";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";

const PART_NAMES: Record<string, string> = {
	site: "site record",
	authoring_app: "editor",
	gateway: "tool connection",
	durable_object: "content storage",
	media: "image storage",
	bundles: "published version",
	theme: "theme",
	sandbox: "build workspace",
	hostname: "address",
};

function VersionTime({ date }: { date: string }) {
	const timestamp = normalizeD1Timestamp(date);
	return <time dateTime={timestamp}>{absoluteTime(timestamp)}</time>;
}

function docsBuildFailureReason(error: string) {
	const message = error.replace(/\u001b\[[0-9;]*m/g, "");
	if (/Missing required title in frontmatter/i.test(message)) {
		const file = message.match(/([^/\\\s:()[\]"'`]+\.mdx?)\b/i)?.[1];
		return file ? `Page ${file} needs a title` : "A page needs a title";
	}
	const firstLine = message.trim().split(/\r?\n/, 1)[0] ?? "";
	return firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
}

function needsGitHubReconnect(error: unknown) {
	return errorMessage(error).startsWith("Reconnect GitHub");
}

export function SitePage({ siteId }: { siteId: string }) {
	useOsFormattingPreferences();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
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
	const [publishingBuildId, setPublishingBuildId] = useState<string>();
	const docs = useQuery({
		...docsSiteWorkspaceQueryOptions(siteId),
		enabled: site?.type === "docs",
		refetchInterval: (query) =>
			publishingBuildId ||
			query.state.data?.changes.some((change) => change.status === "validating")
				? 2_000
				: false,
	});
	const plan = useQuery({
		...siteDeprovisionPlanQueryOptions(siteId),
		enabled: site?.type === "cms" && canManage,
	});
	const missing =
		plan.data?.dependencies.filter(
			(part) => part.status === "absent" && part.kind !== "mcp_app",
		) ?? [];
	const [healthOpen, setHealthOpen] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [dismissedMissing, setDismissedMissing] = useState(false);
	const deletion = useMutation({
		mutationFn: (confirmation: string) =>
			osSiteDeprovisionApi.sites.deprovision({ siteId, confirmation }),
		onSuccess: (result) => {
			storeDeprovisionReceipt({ ...result, name: site!.name });
			setDeleteOpen(false);
			void navigate({ to: "/sites" });
		},
		onError: (error) => {
			if (error instanceof Error && /timed out/i.test(error.message)) {
				queryClient.removeQueries({
					queryKey: siteDeprovisionStatusQueryOptions(siteId).queryKey,
				});
				storeDeprovisionReceipt({
					operationId: "",
					siteId,
					slug: site!.slug,
					name: site!.name,
					status: "checking",
					stage: "Checking request",
					deleted: [],
					errors: [],
				});
				setDeleteOpen(false);
				void navigate({ to: "/sites" });
			}
		},
	});
	const firstPublication =
		docs.data?.site.sourceProvider === "github" &&
		docs.data.site.sourceAuthMode === "connection" &&
		!docs.data.site.activeBuildId;
	const publishingBuild = docs.data?.builds.find(
		(build) => build.id === publishingBuildId,
	);
	const published =
		!!publishingBuildId && docs.data?.site.activeBuildId === publishingBuildId;
	useEffect(() => {
		if (published || publishingBuild?.status === "failed") {
			setPublishingBuildId(undefined);
			void queryClient.invalidateQueries(sitesQueryOptions());
			void queryClient.invalidateQueries(
				siteRecoveryManifestQueryOptions(siteId),
			);
			if (published) toast.success("Documentation published");
			else
				toast.error(
					errorMessage(
						publishingBuild?.error,
						"The documentation build failed.",
					),
				);
		}
	}, [published, publishingBuild, queryClient, siteId]);
	const buildPreview = useMutation({
		mutationFn: () =>
			firstPublication
				? osApi.docs.buildAndPublish({ siteId })
				: osApi.docs.startBuild({ siteId }),
		onSuccess: (result) => {
			void queryClient.invalidateQueries(docsSiteWorkspaceQueryOptions(siteId));
			if (firstPublication) setPublishingBuildId(result.build.id);
			else toast.success("Preview build started");
		},
		onError: (error) => {
			if (!needsGitHubReconnect(error))
				toast.error(
					errorMessage(error, "Could not start the documentation build."),
				);
		},
	});
	const publish = useMutation({
		mutationFn: (input: { buildId: string; rollback: boolean }) =>
			input.rollback
				? osApi.docs.rollbackBuild({ siteId, buildId: input.buildId })
				: osApi.docs.publishBuild({ siteId, buildId: input.buildId }),
		onSuccess: () => {
			void queryClient.invalidateQueries(docsSiteWorkspaceQueryOptions(siteId));
			void queryClient.invalidateQueries(
				siteRecoveryManifestQueryOptions(siteId),
			);
			void queryClient.invalidateQueries(sitesQueryOptions());
			toast.success("Live version updated");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not make this version live.")),
	});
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
	const address = siteUrl ? (
		<KumoLink
			href={siteUrl.href}
			target="_blank"
			rel="noreferrer"
			variant="record"
			className="break-all"
		>
			{siteHost}
		</KumoLink>
	) : (
		<span className="break-all">{siteHost}</span>
	);
	const proposals = (docs.data?.changes ?? []).filter((change) =>
		REVIEWABLE_DOCS_CHANGE_STATUSES.includes(change.status),
	);
	const points = history.data?.recoveryPoints ?? [];
	const changes = [...points].sort((a, b) =>
		(b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
	);
	const publication =
		site.type === "docs"
			? docs.data?.releases.find(
					(release) => release.buildId === site.activeRevisionId,
				)?.createdAt
			: points.find((point) => point.id === site.activeRevisionId)?.createdAt;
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
					siteUrl ? (
						<Button
							onClick={() =>
								window.open(siteUrl.href, "_blank", "noopener,noreferrer")
							}
						>
							Visit site
						</Button>
					) : undefined
				}
				menuLabel="More site actions"
				menu={
					site.editorUrl ? (
						<DropdownMenuLinkItem
							href={site.editorUrl}
							target="_blank"
							rel="noreferrer"
						>
							Open editor
						</DropdownMenuLinkItem>
					) : undefined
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
					<DetailFacts>
						<DetailFact label="Address">
							{address}
							{site.type === "docs" && site.activeRevisionId ? (
								<ClipboardText
									size="sm"
									text={site.url}
									className="mt-1 min-w-0 max-w-full"
								/>
							) : null}
						</DetailFact>
						<DetailFact
							label={site.status === "active" ? "Publication" : "Last live"}
						>
							{site.activeRevisionId ? (
								publication ? (
									<>
										Published <VersionTime date={publication} />
									</>
								) : site.type === "cms" &&
								  /^\d+$/.test(site.activeRevisionId) ? (
									`Version ${site.activeRevisionId}`
								) : (
									"Published version"
								)
							) : (
								"Not published yet"
							)}
						</DetailFact>
					</DetailFacts>
				}
			>
				<TabsContent value="overview">
					<PageSection>
						<SectionTitle>Recent changes</SectionTitle>
						{history.isPending ? <ListSkeleton /> : null}
						{history.isError ? (
							<LoadError
								title="Changes are unavailable"
								error={history.error}
								retrying={history.isFetching}
								onRetry={() => void history.refetch()}
							/>
						) : null}
						{changes.length ? (
							<Collection>
								{changes.slice(0, 5).map((point) => {
									const release = docs.data?.releases.find(
										(release) => release.buildId === point.id,
									);
									const date = release?.createdAt ?? point.createdAt;
									return (
										<li
											key={point.id}
											className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
										>
											<span>
												{date ? (
													<>
														{site.type === "docs" && !release
															? "Built"
															: "Published"}{" "}
														<VersionTime date={date} />
													</>
												) : site.type === "cms" && /^\d+$/.test(point.id) ? (
													`Version ${point.id}`
												) : (
													"Version"
												)}
											</span>
										</li>
									);
								})}
							</Collection>
						) : history.isSuccess ? (
							<Text role="body" tone="secondary">
								No changes yet.
							</Text>
						) : null}
					</PageSection>
				</TabsContent>
				{site.type === "docs" ? (
					<TabsContent value="proposals">
						{canManage ? <SiteImportRepository siteId={siteId} /> : null}
						<PageSection>
							<SectionTitle>Proposed changes</SectionTitle>
							{docs.isPending ? <ListSkeleton /> : null}
							{docs.isError ? (
								<LoadError
									title="Proposed changes are unavailable"
									error={docs.error}
									retrying={docs.isFetching}
									onRetry={() => void docs.refetch()}
								/>
							) : null}
							{docs.data ? (
								<DocsChangeReview
									siteId={siteId}
									changes={proposals}
									canBuild={canManage}
									canCommit={canManage}
								/>
							) : null}
						</PageSection>
					</TabsContent>
				) : null}
				<TabsContent value="versions">
					<PageSection>
						<SectionTitle>Versions</SectionTitle>
						{history.data?.themeCandidates?.length ? (
							<Collection>
								{history.data.themeCandidates.map((candidate) => (
									<li
										key={candidate.id}
										className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
									>
										<div>
											<Text role="body">Version {candidate.version}</Text>
											<Text as="p" role="caption" tone="secondary">
												{candidate.predecessorMatches
													? "Ready to go live"
													: "The live version changed; create a new preview"}
											</Text>
										</div>
										<KumoLink
											href={candidate.previewUrl}
											target="_blank"
											rel="noreferrer"
										>
											Preview
										</KumoLink>
									</li>
								))}
							</Collection>
						) : null}

						{site.type === "docs" && canManage ? (
							<div className="flex flex-wrap items-center gap-3">
								<Button
									variant="outline"
									disabled={
										buildPreview.isPending ||
										!!publishingBuildId ||
										docs.isPending
									}
									onClick={() => buildPreview.mutate()}
								>
									{publishingBuildId
										? "Building and publishing…"
										: firstPublication
											? "Build and publish"
											: "Build preview"}
								</Button>
								<div role="status" className="type-tedix-control">
									{needsGitHubReconnect(buildPreview.error) ? (
										<KumoLink
											href="/admin/connections?q=GitHub"
											target="_blank"
											rel="noreferrer"
											className="inline-flex items-center"
										>
											Reconnect GitHub
										</KumoLink>
									) : null}
								</div>
							</div>
						) : null}
						{history.isError ? (
							<LoadError
								title="Versions are unavailable"
								error={history.error}
								retrying={history.isFetching}
								onRetry={() => void history.refetch()}
							/>
						) : null}
						{site.type === "docs" ? (
							<>
								{docs.isPending ? <ListSkeleton /> : null}
								{docs.isError ? (
									<LoadError
										title="Documentation builds are unavailable"
										error={docs.error}
										retrying={docs.isFetching}
										onRetry={() => void docs.refetch()}
									/>
								) : null}
								{docs.data?.builds.length ? (
									<Collection>
										{docs.data.builds.map((build) => {
											const live = docs.data.site.activeBuildId === build.id;
											const release = docs.data.releases.find(
												(release) => release.buildId === build.id,
											);
											return (
												<li
													key={build.id}
													className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
												>
													<div>
														<Text role="body" className="break-all">
															{release?.createdAt ? (
																<>
																	Published{" "}
																	<VersionTime date={release.createdAt} />
																</>
															) : (
																"Unpublished version"
															)}
														</Text>
														<Text as="p" role="caption" tone="secondary">
															Built{" "}
															{absoluteTime(
																normalizeD1Timestamp(build.createdAt),
															)}
															{build.status !== "complete"
																? ` · ${sentenceCase(build.status)}`
																: ""}
														</Text>
														{build.status === "failed" &&
														build.error?.trim() ? (
															<details className="mt-1 type-tedix-body">
																<summary className="cursor-pointer break-words">
																	{docsBuildFailureReason(build.error)}
																</summary>
																<pre className="mt-2 whitespace-pre-wrap break-all">
																	{build.error}
																</pre>
															</details>
														) : null}
													</div>
													<div className="flex items-center gap-2">
														{live ? (
															<Badge variant="outline">Live</Badge>
														) : build.status === "complete" && canManage ? (
															<Button
																size="sm"
																variant="outline"
																disabled={publish.isPending}
																onClick={() =>
																	publish.mutate({
																		buildId: build.id,
																		rollback: Boolean(release),
																	})
																}
															>
																{release ? "Roll back" : "Make live"}
															</Button>
														) : null}
													</div>
												</li>
											);
										})}
									</Collection>
								) : docs.isSuccess ? (
									<Text role="body" tone="secondary">
										No versions yet.
									</Text>
								) : null}
							</>
						) : (
							<>
								{history.isPending ? <ListSkeleton /> : null}
								{points.length ? (
									<Collection>
										{points.map((point) => (
											<li
												key={point.id}
												className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
											>
												<div>
													<Text role="body">
														{/^\d+$/.test(point.id)
															? `Version ${point.id}`
															: "Version"}
													</Text>
													{point.createdAt ? (
														<Text as="p" role="caption" tone="secondary">
															{absoluteTime(
																normalizeD1Timestamp(point.createdAt),
															)}
														</Text>
													) : null}
												</div>
												{point.active ? (
													<Badge variant="outline">Live</Badge>
												) : null}
											</li>
										))}
									</Collection>
								) : history.isSuccess ? (
									<Text role="body" tone="secondary">
										No versions yet.
									</Text>
								) : null}
							</>
						)}
					</PageSection>
				</TabsContent>
				<TabsContent value="readiness">
					<SiteAgentReadiness url={site.url} brand={site.name} />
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
								{address}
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
					<TabsContent value="settings">
						<PageSection>
							{canManage ? (
								<>
									<Collapsible
										open={
											healthOpen || (missing.length > 0 && !dismissedMissing)
										}
										onOpenChange={(open) => {
											setHealthOpen(open);
											if (!open) setDismissedMissing(true);
										}}
									>
										<CollapsibleTrigger>Health check</CollapsibleTrigger>
										<CollapsibleContent>
											{plan.isPending ? <ListSkeleton /> : null}
											{plan.isError ? (
												<LoadError
													title="Health check is unavailable"
													error={plan.error}
													retrying={plan.isFetching}
													onRetry={() => void plan.refetch()}
												/>
											) : null}
											{missing.length ? (
												<Collection>
													{missing.map((part) => (
														<li key={part.kind} className="px-4 py-3">
															The site's {PART_NAMES[part.kind] ?? part.kind} is
															missing.
														</li>
													))}
												</Collection>
											) : plan.isSuccess ? (
												<Text role="body" tone="secondary">
													No missing parts found.
												</Text>
											) : null}
										</CollapsibleContent>
									</Collapsible>
									<PageSection>
										<SectionTitle>Delete site</SectionTitle>
										<Text role="body" tone="secondary">
											Permanently delete this site and its content, images and
											versions. Connected tool apps are kept.
										</Text>
										<div>
											<Button
												variant="destructive"
												onClick={() => {
													deletion.reset();
													setDeleteOpen(true);
												}}
											>
												Delete site
											</Button>
										</div>
									</PageSection>
								</>
							) : authority.isPending ? (
								<ListSkeleton />
							) : authority.isError && !authority.data ? (
								<LoadError
									title="Permissions are unavailable"
									error={authority.error}
									retrying={authority.isFetching}
									onRetry={() => void authority.refetch()}
								/>
							) : (
								<Text role="body" tone="secondary">
									You need permission to manage this site's settings.
								</Text>
							)}
						</PageSection>
					</TabsContent>
				) : null}
			</DetailLayout>
			<TypedConfirmDialog
				open={deleteOpen}
				onOpenChange={setDeleteOpen}
				title={`Delete ${site.name}?`}
				description="This permanently deletes the site's content, images, versions and editor. Connected tool apps are kept."
				expectedName={site.slug}
				nameLabel="Site slug"
				confirmLabel="Delete site"
				pendingLabel="Deleting…"
				destructive
				isPending={deletion.isPending}
				error={deletion.error}
				onConfirm={(confirmation) => deletion.mutate(confirmation)}
			/>
		</Tabs>
	);
}

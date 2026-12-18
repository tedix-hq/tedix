import { SegmentedControl } from "@/components/kumo/segmented-control";
import { useStore } from "@tanstack/react-form";
import { Input } from "@/components/kumo/input";
import type { CmsTemplateSlug } from "@tedix/api-contract/schemas/cms-template";
import type { SiteSummarySchema } from "@tedix/api-contract/contracts/sites";
import { Globe, Plus } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import {
	Alert,
	AlertTitle,
	AlertDescription,
	LoadError,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import {
	DataTable,
	RowActionsMenu,
	type TableColumn,
} from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Label } from "@/components/kumo/label";
import { Link as KumoLink } from "@/components/kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { SectionTitle } from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { getOsSurface } from "@/lib/os-navigation";
import { SearchInput } from "@/components/kumo/search-input";
import { Surface } from "@/components/kumo/surface";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { SiteDeleteStatus } from "@/components/site-delete-status";
import { osApi } from "@/lib/api";
import { sentenceCase, useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { parseSiteUrl } from "@/lib/site-url";
import { normalizeD1Timestamp, relativeTime, absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { resolveOsTenant } from "@/shared/os-tenant";
import {
	docsSiteWorkspaceQueryOptions,
	sitesQueryOptions,
	sitesReconciliationQueryOptions,
} from "@/lib/query-options/sites";
import { osQuery } from "@/lib/os-query-options";

function GitHubDocsForm({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const [page, setPage] = useState(1);
	const [selected, setSelected] = useState("");
	const [folder, setFolder] = useState("docs");
	const [accessMode, setAccessMode] = useState<"public" | "organization">(
		"organization",
	);
	const [siteId, setSiteId] = useState("");
	const repositories = useQuery(
		osQuery.docs.listGitHubRepositories.queryOptions({ input: { page } }),
	);
	const repo = repositories.data?.repositories.find(
		(item) => `${item.connection}:${item.name}` === selected,
	);
	const create = useMutation({
		mutationFn: async () => {
			if (!repo) throw new Error("Choose a GitHub repository.");
			let id = siteId;
			if (!id) {
				const name = repo.name.slice(repo.name.indexOf("/") + 1);
				const slug = name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.slice(0, 63)
					.replace(/^-|-$/g, "");
				const { site } = await osApi.docs.upsertSite({
					title: name,
					slug,
					description: `Documentation for ${name}`,
					sourceProvider: "github",
					sourceAuthMode: "connection",
					githubConnection: repo.connection,
					repositoryUrl: `https://github.com/${repo.name}.git`,
					branch: repo.branch,
					contentRoot: folder.trim(),
					accessMode,
				});
				id = site.id;
				setSiteId(id);
				void queryClient.invalidateQueries(sitesQueryOptions());
			}
			return osApi.docs.buildAndPublish({ siteId: id });
		},
	});
	const status = useQuery({
		...docsSiteWorkspaceQueryOptions(siteId),
		enabled: !!create.data,
		refetchInterval: (query) => {
			const build = query.state.data?.builds.find(
				(item) => item.id === create.data?.build.id,
			);
			return build &&
				(query.state.data?.site.activeBuildId === build.id ||
					build.status === "failed")
				? false
				: 2_000;
		},
	});
	const build = status.data?.builds.find(
		(item) => item.id === create.data?.build.id,
	);
	const live = Boolean(build && status.data?.site.activeBuildId === build.id);
	const siteUrl = status.data?.site.canonicalUrl;
	const problem = create.isError
		? errorMessage(create.error, "Could not start publishing documentation.")
		: build?.status === "failed"
			? errorMessage(build.error, "The documentation build failed.")
			: null;
	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				create.mutate();
			}}
		>
			<SectionTitle>From a GitHub repository</SectionTitle>
			{repositories.isPending ? <ListSkeleton /> : null}
			{repositories.isError ? (
				<LoadError
					title="Could not load repositories"
					error={repositories.error}
					retrying={repositories.isFetching}
					onRetry={() => void repositories.refetch()}
				/>
			) : null}
			{repositories.data?.connected === false ? (
				<KumoLink
					href="/admin/connections?q=GitHub"
					target="_blank"
					rel="noreferrer"
				>
					Connect GitHub
				</KumoLink>
			) : null}
			{repositories.data?.connected ? (
				<>
					<div className="grid gap-1">
						<Label htmlFor="docs-repository">Repository</Label>
						<Select
							value={selected || null}
							disabled={!!siteId || create.isPending}
							onValueChange={(value) => setSelected(value ?? "")}
						>
							<SelectTrigger id="docs-repository">
								<SelectValue placeholder="Choose a repository" />
							</SelectTrigger>
							<SelectContent>
								{repositories.data.repositories.map((item) => {
									const key = `${item.connection}:${item.name}`;
									return (
										<SelectItem key={key} value={key}>
											{item.name} ·{" "}
											{item.connection === "github"
												? "GitHub"
												: "GitHub API key"}
										</SelectItem>
									);
								})}
							</SelectContent>
						</Select>
					</div>
					{!siteId && (page > 1 || repositories.data.hasMore) ? (
						<div className="flex gap-2">
							<Button
								type="button"
								disabled={page === 1 || create.isPending}
								onClick={() => {
									setSelected("");
									setPage(page - 1);
								}}
							>
								Previous
							</Button>
							<Button
								type="button"
								disabled={!repositories.data.hasMore || create.isPending}
								onClick={() => {
									setSelected("");
									setPage(page + 1);
								}}
							>
								Next
							</Button>
						</div>
					) : null}
					<label className="grid gap-1">
						Folder
						<Input
							value={folder}
							disabled={!!siteId || create.isPending}
							onChange={(event) => setFolder(event.target.value)}
							required
						/>
					</label>
					<div className="grid gap-1">
						<Label htmlFor="docs-readers">Readers</Label>
						<Select
							value={accessMode}
							disabled={!!siteId || create.isPending}
							onValueChange={(value) =>
								setAccessMode(value === "public" ? "public" : "organization")
							}
						>
							<SelectTrigger id="docs-readers">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="organization">People in the org</SelectItem>
								<SelectItem value="public">Anyone</SelectItem>
							</SelectContent>
						</Select>
					</div>
				</>
			) : null}
			{problem ? (
				<p role="alert">
					{problem.startsWith("Reconnect GitHub") ? (
						<KumoLink
							href="/admin/connections?q=GitHub"
							target="_blank"
							rel="noreferrer"
						>
							Reconnect GitHub
						</KumoLink>
					) : (
						problem
					)}
				</p>
			) : null}
			{status.isError ? (
				<LoadError
					title="Could not load publishing status."
					error={status.error}
					retrying={status.isFetching}
					onRetry={() => void status.refetch()}
				/>
			) : null}
			{create.data && !problem && !status.isError ? (
				<p role="status">
					{live
						? "Published"
						: build?.status === "complete"
							? "Publishing…"
							: "Building documentation…"}
				</p>
			) : null}
			{live && siteUrl ? (
				<div className="flex flex-wrap items-center gap-2">
					<KumoLink href={siteUrl}>{siteUrl}</KumoLink>
					<ClipboardText
						size="sm"
						text={siteUrl}
						className="min-w-0 max-w-full"
					/>
				</div>
			) : null}
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="outline"
					disabled={create.isPending}
					onClick={() => {
						void queryClient.invalidateQueries(sitesQueryOptions());
						onClose();
					}}
				>
					{siteId ? "Close" : "Cancel"}
				</Button>
				{!create.data || problem ? (
					<Button
						type="submit"
						disabled={!repo || !folder.trim() || create.isPending}
					>
						{create.isPending ? "Starting…" : siteId ? "Try again" : "Create"}
					</Button>
				) : null}
			</div>
		</form>
	);
}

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
					<KumoLink
						href={`/sites/${encodeURIComponent(site.id)}`}
						variant="record"
						className="break-all font-medium"
					>
						{site.name}
					</KumoLink>
					{site.type === "docs" ? <Badge variant="outline">Docs</Badge> : null}
				</div>
				{siteUrl ? (
					<KumoLink
						href={siteUrl.href}
						target="_blank"
						rel="noreferrer"
						variant="record"
						className="break-all text-kumo-subtle type-tedix-control"
					>
						{siteUrl.host}
					</KumoLink>
				) : (
					<span className="break-all text-kumo-subtle type-tedix-control">
						{site.url}
					</span>
				)}
			</div>
		</div>
	);
}

function SiteStatus({ site }: { site: SiteSummary }) {
	const label =
		site.status === "paused" ? "Archived" : sentenceCase(site.status);
	return (
		<Badge variant={site.status === "active" ? "secondary" : "warning"}>
			{label}
		</Badge>
	);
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
	const cmsSiteQuota = sites.data?.cmsSiteQuota;
	const cmsSiteLimitReached =
		cmsSiteQuota !== undefined &&
		cmsSiteQuota.limit !== -1 &&
		cmsSiteQuota.used >= cmsSiteQuota.limit;
	const reconciliation = useQuery(sitesReconciliationQueryOptions());
	const queryClient = useQueryClient();
	const [newSiteTemplate, setNewSiteTemplate] =
		useState<CmsTemplateSlug>("marketing");
	const [createOpen, setCreateOpen] = useState(false);
	const [siteType, setSiteType] = useState<"website" | "docs">("website");
	const [siteSearch, setSiteSearch] = useState("");
	const createCmsSite = useMutation({
		mutationFn: (input: {
			name: string;
			slug: string;
			templateSlug: CmsTemplateSlug;
		}) => osApi.sites.createCms(input),
		onSuccess: (result) => {
			createSiteForm.reset();
			setCreateOpen(false);
			void queryClient.invalidateQueries(sitesQueryOptions());
			void queryClient.invalidateQueries(sitesReconciliationQueryOptions());
			toast.success(
				result.readyForAuthoring
					? `${result.slug} is ready for authoring.`
					: `${result.slug} was created. Deploy its theme before adding content.`,
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not create the site.")),
	});
	const createSiteForm = useZodForm({
		schema: z.object({
			name: z.string().trim().min(1, "Name is required.").max(100),
			slug: z
				.string()
				.trim()
				.min(1, "Slug is required.")
				.max(63)
				.regex(
					/^[a-z0-9]+(-[a-z0-9]+)*$/,
					"Use lowercase letters, numbers, and single hyphens.",
				),
		}),
		defaultValues: { name: "", slug: "" },
		onSubmit: ({ value }) => {
			createCmsSite.mutate({ ...value, templateSlug: newSiteTemplate });
		},
	});
	const createSiteValues = useStore(
		createSiteForm.store,
		(state) => state.values,
	);

	const siteRows = sites.data?.sites ?? [];
	const search = siteSearch.trim().toLowerCase();
	const filteredSites = siteRows.filter((site) =>
		[site.name, site.url].some((value) => value.toLowerCase().includes(search)),
	);
	const check = useMutation({
		mutationFn: () => osApi.sites.runReconciliation({}),
		onSuccess: () => {
			void queryClient.invalidateQueries(sitesReconciliationQueryOptions());
			toast.success("Health check finished");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "The site health check failed.")),
	});
	return (
		<PageShell
			width="bleed"
			title={surface.label}
			description={surface.description}
			actions={
				<RowActionsMenu label="Site actions">
					<DropdownMenuItem
						disabled={check.isPending}
						onClick={() => check.mutate()}
					>
						Check now
					</DropdownMenuItem>
				</RowActionsMenu>
			}
		>
			<ListLayout
				toolbar={
					<>
						<SearchInput
							aria-label="Search sites"
							placeholder="Search by site or domain"
							value={siteSearch}
							onChange={(event) => setSiteSearch(event.target.value)}
							containerClassName="w-full lg:max-w-md"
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
				{canCreateCmsSite && createOpen ? (
					<Surface
						id="create-cms-site"
						tier="panel"
						className="@container grid w-full max-w-3xl min-w-0 gap-4 p-4 sm:p-5"
					>
						<SectionTitle>New site</SectionTitle>
						<SegmentedControl
							ariaLabel="Site type"
							value={siteType}
							onValueChange={setSiteType}
							options={[
								{ value: "website", label: "Website" },
								{ value: "docs", label: "Documentation" },
							]}
						/>
						{siteType === "docs" ? (
							<GitHubDocsForm onClose={() => setCreateOpen(false)} />
						) : (
							<form
								className="grid items-start gap-4 @min-[34rem]:grid-cols-3"
								onSubmit={(event) => {
									event.preventDefault();
									void createSiteForm.handleSubmit();
								}}
							>
								<p className="col-span-full type-tedix-body text-kumo-subtle">
									Create a site and its authoring tools. Deploy a theme when you
									are ready to publish.
								</p>
								<FormField form={createSiteForm} name="name" label="Name">
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											maxLength={100}
											required
										/>
									)}
								</FormField>
								<FormField form={createSiteForm} name="slug" label="Slug">
									{(field, meta) => (
										<FormInput
											field={field}
											{...meta}
											maxLength={63}
											required
											pattern="[a-z0-9]+(-[a-z0-9]+)*"
										/>
									)}
								</FormField>
								<div className="grid gap-2">
									<Label htmlFor="new-cms-template">Starter template</Label>
									<Select
										value={newSiteTemplate}
										items={{
											starter: "Starter",
											blog: "Blog",
											portfolio: "Portfolio",
											marketing: "Marketing",
											tedix: "Tedix",
										}}
										onValueChange={(value) =>
											setNewSiteTemplate(value as CmsTemplateSlug)
										}
									>
										<SelectTrigger id="new-cms-template">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="starter">Starter</SelectItem>
											<SelectItem value="blog">Blog</SelectItem>
											<SelectItem value="portfolio">Portfolio</SelectItem>
											<SelectItem value="marketing">Marketing</SelectItem>
											<SelectItem value="tedix">Tedix</SelectItem>
										</SelectContent>
									</Select>
								</div>
								<div className="col-span-full flex flex-wrap justify-end gap-2">
									<Button
										type="button"
										variant="outline"
										onClick={() => setCreateOpen(false)}
									>
										Cancel
									</Button>
									<Button
										type="submit"
										disabled={
											createCmsSite.isPending ||
											cmsSiteLimitReached ||
											!createSiteValues.name.trim() ||
											!createSiteValues.slug.trim()
										}
									>
										{createCmsSite.isPending ? "Creating…" : "New site"}
									</Button>
								</div>
							</form>
						)}
					</Surface>
				) : null}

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
				{reconciliation.isError ? (
					<LoadError
						title="Could not load site health."
						error={reconciliation.error}
						retrying={reconciliation.isFetching}
						onRetry={() => void reconciliation.refetch()}
					/>
				) : null}
				{reconciliation.data?.issues.length ? (
					<Alert>
						<AlertTitle>Some sites need attention</AlertTitle>
						<AlertDescription>
							<ul>
								{reconciliation.data.issues.map((issue) => (
									<li key={`${issue.siteId}:${issue.code}`}>
										<Link to="/sites/$siteId" params={{ siteId: issue.siteId }}>
											{issue.slug}
										</Link>
										: {issue.detail}
									</li>
								))}
							</ul>
						</AlertDescription>
					</Alert>
				) : null}
				{sites.isError ? (
					<LoadError
						title="Sites are unavailable"
						error={sites.error}
						onRetry={() => void sites.refetch()}
						retrying={sites.isFetching}
					/>
				) : null}
				{!sites.isError || sites.data ? (
					<DataTable
						data={filteredSites}
						columns={siteColumns}
						rowKey="id"
						scrollLabel="Sites"
						isLoading={sites.isPending}
						emptyTitle={siteRows.length ? "No matching sites" : "No sites yet"}
						emptyMessage={
							siteRows.length
								? "Try another name or domain."
								: canCreateCmsSite
									? "Choose New site to start publishing."
									: "Ask an organization admin to add a site."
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
				) : null}
			</ListLayout>
			<SiteDeleteStatus />
		</PageShell>
	);
}

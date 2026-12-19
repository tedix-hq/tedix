import { CatalogAdminActivity } from "@/components/catalog-admin-activity";
import { LoadError } from "@/components/kumo/alert";
import { formatCount } from "@/lib/format";
import { LoadingArea } from "@/components/loading-area";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { AppLogo } from "@/components/app-logo";
import {
	CATALOG_HEALTH,
	CatalogHealthBadge,
} from "@/components/app-store-shared";
import { isLocalSession } from "@/lib/local-inference";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@/components/kumo/link";
import type { ListCatalogAppsInput } from "@tedix/api-contract/schemas/catalog-apps";
import { Code, Globe, Stack, Wrench } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { SearchInput } from "@/components/kumo/search-input";
import {
	PageBack,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	CATALOG_PAGE_SIZE,
	catalogCategoryLabel,
	catalogListInput,
	type CatalogRouteSearch,
} from "@/lib/catalog-search";
import {
	catalogCategoriesQueryOptions,
	catalogHealthSummaryQueryOptions,
	catalogListQueryOptions,
	catalogStatsQueryOptions,
} from "@/lib/query-options/apps";

type CatalogListData = Awaited<
	ReturnType<typeof import("@/lib/api").osApi.catalog.list>
>;
type CatalogApp = CatalogListData["apps"][number];

const catalogGridClass = "grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-3";

export function CatalogGridSkeleton() {
	return (
		<div className={catalogGridClass} aria-hidden>
			{Array.from({ length: 6 }, (_, index) => (
				<Skeleton key={index} className="h-40 rounded-xl" />
			))}
		</div>
	);
}

function AppCard({ app }: { app: CatalogApp }) {
	return (
		<Link
			variant="plain"
			href={`/explore/apps/${app.slug ?? app.id}`}
			className="block min-w-0"
		>
			<Card
				size="sm"
				className="group h-full hover:border-kumo-brand/40 hover:bg-kumo-tint"
			>
				<CardHeader className="flex flex-row items-start gap-3 space-y-0">
					<AppLogo
						id={app.slug ?? app.id}
						logoUrl={app.logoUrl}
						domain={isLocalSession() ? null : app.website}
						name={app.name}
						size="lg"
					/>
					<div className="min-w-0 flex-1">
						<div className="flex min-w-0 flex-wrap items-center gap-2">
							<CardTitle className="min-w-0 [overflow-wrap:anywhere]">
								{app.name}
							</CardTitle>
							{app.healthStatus && app.healthStatus !== "unknown" ? (
								<CatalogHealthBadge status={app.healthStatus} />
							) : null}
						</div>
						{app.developer ? (
							<CardDescription className="[overflow-wrap:anywhere] sm:truncate">
								by {app.developer}
							</CardDescription>
						) : null}
					</div>
				</CardHeader>
				<CardContent className="space-y-3">
					{app.description ? (
						<>
							<Text
								as="p"
								role="body"
								tone="secondary"
								className="line-clamp-2 [overflow-wrap:anywhere]"
							>
								{app.description}
							</Text>
							<Text
								as="span"
								role="label"
								className="block w-fit text-kumo-brand group-hover:underline"
							>
								Read more
							</Text>
						</>
					) : null}
					<div className="flex flex-wrap items-center gap-1.5">
						{app.category ? (
							<Badge variant="secondary">
								{catalogCategoryLabel(app.category)}
							</Badge>
						) : null}
						{app.connectorType === "MCP" ? (
							<Badge variant="outline" className="gap-1">
								<Code className="size-3" />
								MCP
							</Badge>
						) : null}
						{app.connectorType === "SERVICE" ? (
							<Badge variant="outline" className="gap-1">
								<Globe className="size-3" />
								Service
							</Badge>
						) : null}
						{!app.installability.installable ? (
							<Badge variant="outline">
								{app.installability.state === "listing_only"
									? "Listing only"
									: "Setup needed"}
							</Badge>
						) : null}
						{(app.mcpToolCount ?? 0) > 0 ? (
							<Badge variant="secondary" className="gap-1">
								<Wrench className="size-3" />
								{app.mcpToolCount} {app.mcpToolCount === 1 ? "tool" : "tools"}
							</Badge>
						) : null}
					</div>
				</CardContent>
			</Card>
		</Link>
	);
}

const CONNECTOR_OPTIONS = {
	MCP: "MCP server",
	SERVICE: "Service",
	FIRST_PARTY_ECOSYSTEM: "First-party integration",
	NATIVE: "Native app",
} as const;
const CATALOG_HEALTH_OPTIONS = Object.keys(
	CATALOG_HEALTH,
) as CatalogRouteSearch["healthStatus"][];
const SORT_OPTIONS = {
	name: "Name",
	sourceCreatedAt: "Date added",
	updatedAt: "Last updated",
	lastSyncedAt: "Last synced",
} as const;

export function AppStorePage({
	search,
	updateSearch,
}: {
	search: CatalogRouteSearch;
	updateSearch: (patch: Partial<CatalogRouteSearch>) => void;
}) {
	const [moreFilters, setMoreFilters] = useState(
		Boolean(search.connectorType || search.healthStatus || search.sortBy),
	);
	const advancedFilterCount = [
		search.connectorType,
		search.healthStatus,
		search.sortBy,
	].filter(Boolean).length;
	const input: ListCatalogAppsInput = catalogListInput(search);
	const { data, isError, isFetching, isPending, isPlaceholderData, refetch } =
		useQuery({
			...catalogListQueryOptions(input),
			placeholderData: keepPreviousData,
		});
	const categoriesQuery = useQuery(catalogCategoriesQueryOptions());
	const categories = categoriesQuery.data ?? [];
	const apps = data?.apps ?? [];
	const resultsPending = isPending || isPlaceholderData;
	const emptyLaterPage = apps.length === 0 && search.offset > 0;
	const visibleRange = apps.length
		? `${search.offset + 1}–${search.offset + apps.length}`
		: "0";
	// Keystrokes must not wait for URL navigation or catalog requests.
	const [searchDraft, setSearchDraft] = useState(search.search ?? "");
	const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const submittedSearch = useRef<string | null>(null);
	const composingSearch = useRef(false);
	useEffect(() => {
		const value = search.search ?? "";
		if (submittedSearch.current === value) {
			// Acknowledge our navigation without overwriting newer keystrokes.
			submittedSearch.current = null;
			return;
		}
		clearTimeout(searchTimer.current);
		setSearchDraft(value);
	}, [search.search]);
	useEffect(() => () => clearTimeout(searchTimer.current), []);
	const submitSearch = (value: string) => {
		clearTimeout(searchTimer.current);
		submittedSearch.current = value;
		updateSearch({ search: value || undefined, offset: 0 });
	};
	const changeSearch = (value: string) => {
		setSearchDraft(value);
		clearTimeout(searchTimer.current);
		if (!composingSearch.current) {
			searchTimer.current = setTimeout(() => submitSearch(value), 250);
		}
	};
	const hasFilters = Boolean(
		search.search ||
		search.category ||
		search.connectorType ||
		search.healthStatus ||
		search.sortBy,
	);
	const clearFilters = () => {
		clearTimeout(searchTimer.current);
		setSearchDraft("");
		submittedSearch.current = "";
		updateSearch({
			search: undefined,
			category: undefined,
			connectorType: undefined,
			healthStatus: undefined,
			sortBy: undefined,
			offset: 0,
		});
	};

	return (
		<PageShell
			width="lg"
			divided
			above={<PageBack render={<Link href="/apps" />}>Installed apps</PageBack>}
			title="Browse apps"
			description="Find apps to add to your organization."
		>
			<ListLayout
				toolbarProps={{
					"aria-label": "App catalog filters",
					className:
						"grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_12rem_auto]",
				}}
				toolbar={
					<>
						<div className="col-span-2 sm:col-span-1">
							<SearchInput
								aria-label="Search the app catalog"
								value={searchDraft}
								placeholder="Search apps…"
								onChange={(event) => changeSearch(event.target.value)}
								onCompositionStart={() => {
									composingSearch.current = true;
									clearTimeout(searchTimer.current);
								}}
								onCompositionEnd={(event) => {
									composingSearch.current = false;
									changeSearch(event.currentTarget.value);
								}}
								onKeyDown={(event) => {
									if (event.key === "Enter" && !composingSearch.current) {
										event.preventDefault();
										submitSearch(searchDraft);
									}
								}}
							/>
						</div>
						<Select
							value={search.category ?? "all"}
							onValueChange={(value) =>
								updateSearch({
									category: value === "all" ? undefined : (value ?? undefined),
									offset: 0,
								})
							}
						>
							<SelectTrigger aria-label="Filter catalog by category">
								<SelectValue>
									{search.category
										? catalogCategoryLabel(search.category)
										: "All categories"}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All categories</SelectItem>
								{categories.map((item) =>
									item.name ? (
										<SelectItem key={item.name} value={item.name}>
											{catalogCategoryLabel(item.name)} ({item.count})
										</SelectItem>
									) : null,
								)}
							</SelectContent>
						</Select>
						<Button
							variant="outline"
							aria-expanded={moreFilters}
							aria-controls="catalog-advanced-filters"
							onClick={() => setMoreFilters(!moreFilters)}
						>
							More filters
							{advancedFilterCount ? ` (${advancedFilterCount})` : ""}
						</Button>
					</>
				}
			>
				{categoriesQuery.isError ? (
					<LoadError
						title="Category filters are unavailable"
						help="You can still search and browse apps."
						error={categoriesQuery.error}
						onRetry={() => void categoriesQuery.refetch()}
						retrying={categoriesQuery.isFetching}
					/>
				) : null}
				{moreFilters && (
					<div
						id="catalog-advanced-filters"
						className="grid min-w-0 gap-3 sm:grid-cols-3"
					>
						<Select
							value={search.connectorType ?? "all"}
							onValueChange={(value) =>
								updateSearch({
									connectorType:
										value === "all"
											? undefined
											: (value as CatalogRouteSearch["connectorType"]),
									offset: 0,
								})
							}
						>
							<SelectTrigger aria-label="Filter catalog by connector type">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All connector types</SelectItem>
								{Object.entries(CONNECTOR_OPTIONS).map(([value, label]) => (
									<SelectItem key={value} value={value}>
										{label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select
							value={search.healthStatus ?? "all"}
							onValueChange={(value) =>
								updateSearch({
									healthStatus:
										value === "all"
											? undefined
											: (value as CatalogRouteSearch["healthStatus"]),
									offset: 0,
								})
							}
						>
							<SelectTrigger aria-label="Filter catalog by health">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All health states</SelectItem>
								{CATALOG_HEALTH_OPTIONS.map((value) =>
									value ? (
										<SelectItem key={value} value={value}>
											{CATALOG_HEALTH[value].label}
										</SelectItem>
									) : null,
								)}
							</SelectContent>
						</Select>
						<Select
							value={search.sortBy ?? "default"}
							onValueChange={(value) =>
								updateSearch({
									sortBy:
										value === "default"
											? undefined
											: (value as CatalogRouteSearch["sortBy"]),
									offset: 0,
								})
							}
						>
							<SelectTrigger aria-label="Sort catalog apps">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="default">Default sort</SelectItem>
								{Object.entries(SORT_OPTIONS).map(([value, label]) => (
									<SelectItem key={value} value={value}>
										{label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				)}
				{!isError && (
					<Text as="p" role="label" tone="secondary" aria-live="polite">
						{resultsPending ? (
							"Searching apps…"
						) : (
							<>
								Showing {visibleRange} of {formatCount(data?.total ?? 0)}{" "}
								{data?.total === 1 ? "app" : "apps"}
							</>
						)}
					</Text>
				)}
				{isError ? (
					<LoadError
						title="Couldn't load apps"
						onRetry={refetch}
						retrying={isFetching}
					/>
				) : isPending && !data ? (
					<CatalogGridSkeleton />
				) : apps.length ? (
					<div className={catalogGridClass}>
						{apps.map((app) => (
							<AppCard key={app.id} app={app} />
						))}
					</div>
				) : !resultsPending ? (
					<Empty appearance="quiet">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Stack aria-hidden="true" />
							</EmptyMedia>
							<EmptyTitle>
								{emptyLaterPage
									? "No apps on this page"
									: hasFilters
										? "No apps match your filters"
										: "No apps available"}
							</EmptyTitle>
							{!emptyLaterPage && (
								<EmptyDescription>
									{hasFilters
										? "Try a different search or clear the filters."
										: "Check back when apps have been added to the catalog."}
								</EmptyDescription>
							)}
						</EmptyHeader>
						{emptyLaterPage ? (
							<EmptyContent>
								<Button
									variant="outline"
									onClick={() => updateSearch({ offset: 0 })}
								>
									Back to first page
								</Button>
							</EmptyContent>
						) : hasFilters ? (
							<EmptyContent>
								<Button variant="outline" onClick={clearFilters}>
									Clear filters
								</Button>
							</EmptyContent>
						) : null}
					</Empty>
				) : null}
				{search.offset > 0 || data?.pagination.hasMore ? (
					<nav
						aria-label="Catalog pagination"
						className="flex justify-center gap-2"
					>
						<Button
							variant="outline"
							disabled={resultsPending || search.offset === 0}
							onClick={() =>
								updateSearch({
									offset: Math.max(0, search.offset - CATALOG_PAGE_SIZE),
								})
							}
						>
							Previous page
						</Button>
						<Button
							variant="outline"
							disabled={resultsPending || !data?.pagination.hasMore}
							onClick={() =>
								updateSearch({ offset: search.offset + CATALOG_PAGE_SIZE })
							}
						>
							Next page
						</Button>
					</nav>
				) : null}
			</ListLayout>
			{!isLocalSession() ? (
				<Collapsible>
					<CollapsibleDefaultTrigger className="w-fit text-kumo-subtle">
						Catalog diagnostics
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<CatalogDiagnostics />
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</PageShell>
	);
}

function CatalogDiagnostics() {
	const statsQuery = useQuery(catalogStatsQueryOptions());
	const healthQuery = useQuery(catalogHealthSummaryQueryOptions());
	const failedQueries = [statsQuery, healthQuery].filter(
		(query) => query.isError,
	);
	if (failedQueries.length)
		return (
			<LoadError
				title="Catalog diagnostics are unavailable"
				help="You can still browse apps."
				error={failedQueries[0]?.error}
				onRetry={() => {
					for (const query of failedQueries) void query.refetch();
				}}
				retrying={failedQueries.some((query) => query.isFetching)}
			/>
		);
	if (!statsQuery.data || !healthQuery.data)
		return <LoadingArea label="Loading catalog diagnostics" />;
	const stats = statsQuery.data;
	const health = healthQuery.data;
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Catalog overview</SectionTitle>
					<SectionDescription>
						Current inventory and connector coverage.
					</SectionDescription>
				</SectionHeading>
				{health.scanBacklog ? (
					<Badge variant="outline">
						{formatCount(health.scanBacklog.dueNow)} scans due
					</Badge>
				) : null}
			</SectionHeader>
			<MetricGrid columns={4} appearance="bounded">
				<MetricItem label="Total apps" value={formatCount(stats.total)} />
				<MetricItem label="MCP apps" value={formatCount(stats.mcp)} />
				<MetricItem
					label="Interactive"
					value={formatCount(stats.withInteractive)}
				/>
				<MetricItem label="With writes" value={formatCount(stats.withWrites)} />
			</MetricGrid>
			<CatalogAdminActivity />
		</PageSection>
	);
}

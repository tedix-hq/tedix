import { Code, Globe, Wrench } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { AppLogo } from "@/components/app-logo";
import { CatalogHealthBadge } from "@/components/app-store-shared";
import { CatalogAdminActivity } from "@/components/catalog-admin-activity";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Link } from "@/components/kumo/link";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { catalogCategoryLabel } from "@/lib/catalog-search";
import { formatCount } from "@/lib/format";
import { isLocalSession } from "@/lib/local-inference";
import {
	catalogHealthSummaryQueryOptions,
	catalogStatsQueryOptions,
} from "@/lib/query-options/apps";

type CatalogListData = Awaited<
	ReturnType<typeof import("@/lib/api").osApi.catalog.list>
>;
type CatalogApp = CatalogListData["apps"][number];

export const catalogGridClass =
	"grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-3";

export function CatalogGridSkeleton() {
	return (
		<div className={catalogGridClass} aria-hidden>
			{Array.from({ length: 6 }, (_, index) => (
				<Skeleton key={index} className="h-40 rounded-xl" />
			))}
		</div>
	);
}

export function AppCard({ app }: { app: CatalogApp }) {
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

export function CatalogDiagnostics() {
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

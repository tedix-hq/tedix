import { Wrench } from "@phosphor-icons/react";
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
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { catalogDescription } from "@/lib/catalog-description";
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

export function AppCard({
	app,
	readyIsGiven = false,
	added = false,
}: {
	app: CatalogApp;
	/** The organization already has this app. */
	added?: boolean;
	/** Every app listed here can be added, so the cards leave that pill out. */
	readyIsGiven?: boolean;
}) {
	const { installable } = app.installability;
	const description = catalogDescription(app.description, { brief: true });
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
							{app.noSignIn &&
							app.installability.installable &&
							app.healthStatus !== "requires_auth" ? (
								<Badge>No sign-in required</Badge>
							) : null}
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
					{description ? (
						<>
							<Text
								as="p"
								role="body"
								tone="secondary"
								className="[overflow-wrap:anywhere]"
							>
								{description}
							</Text>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="block w-fit group-hover:underline"
							>
								Read more
							</Text>
						</>
					) : null}
					{app.installability.note ? (
						<Text as="p" role="body" className="[overflow-wrap:anywhere]">
							{app.installability.note}
						</Text>
					) : null}
					<div className="flex flex-wrap items-center gap-1.5">
						{app.category ? (
							<Badge variant="secondary">
								{catalogCategoryLabel(app.category)}
							</Badge>
						) : null}
						{added ? (
							<Badge variant="success">Added</Badge>
						) : installable && readyIsGiven ? null : (
							<Badge variant={installable ? "success" : "outline"}>
								{installable ? "Ready to add" : "Not available yet"}
							</Badge>
						)}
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

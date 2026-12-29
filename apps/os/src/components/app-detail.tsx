import { Wrench } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Link as RouterLink, useParams } from "@tanstack/react-router";
import { useMemo } from "react";
import { AppTabHeader } from "@/components/app-detail-tab-shared";
import { AppLifecyclePanel } from "@/components/app-lifecycle-panel";
import {
	AppLiveTools,
	signInFreeCatalogMcpAddress,
} from "@/components/app-live-tools";
import {
	AppToolRow,
	appOverviewToolPreview,
	sortTools,
} from "@/components/app-tool-row";
import { widgetOrigin } from "@/components/app-widget-preview";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Collection, PageSection } from "@/components/kumo/page";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Skeleton } from "@/components/kumo/skeleton";
import { formatPercentPoints } from "@/lib/format";
import {
	appAdaptersListQueryOptions,
	appAnalyticsRange,
	appDetailQueryOptions,
	appMetricsQueryOptions,
	contentSourcesQueryOptions,
} from "@/lib/query-options/apps";

// ---------------------------------------------------------------------------
// Overview tab
// ---------------------------------------------------------------------------

/** Compact navigation fact linking into the sub-route that owns the number. */
function OverviewStat({
	label,
	value,
	sub,
	to,
	appId,
}: {
	label: string;
	value: string;
	sub?: string;
	to: "/apps/$appId/tools" | "/apps/$appId/content" | "/apps/$appId/analytics";
	appId: string;
}) {
	return (
		<MetricItem
			className="relative hover:bg-kumo-tint"
			emphasis="dialog"
			label={
				<Link
					variant="record"
					href={to.replace("$appId", appId)}
					className="after:absolute after:inset-0 after:content-['']"
				>
					{label}
				</Link>
			}
			value={value}
			description={sub}
		/>
	);
}

function AppOverviewSummary({
	appId,
	tools,
	adapters,
	contentSources,
	sessions,
	successRate,
}: {
	appId: string;
	tools: { enabled: number; total: number };
	adapters: { enabled: number; total: number } | null;
	contentSources: number | null;
	sessions: number | null;
	successRate: number | null;
}) {
	return (
		<MetricGrid aria-label="App overview" columns={4} appearance="bounded">
			<OverviewStat
				label="Tools"
				value={`${tools.enabled}/${tools.total}`}
				sub="enabled"
				to="/apps/$appId/tools"
				appId={appId}
			/>
			<OverviewStat
				label="Adapters"
				value={adapters ? `${adapters.enabled}/${adapters.total}` : "—"}
				sub="active"
				to="/apps/$appId/tools"
				appId={appId}
			/>
			<OverviewStat
				label="Content sources"
				value={contentSources == null ? "—" : String(contentSources)}
				sub="configured"
				to="/apps/$appId/content"
				appId={appId}
			/>
			<OverviewStat
				label="Sessions (30d)"
				value={sessions == null ? "—" : String(sessions)}
				sub={
					successRate == null
						? undefined
						: `${formatPercentPoints(successRate)} success`
				}
				to="/apps/$appId/analytics"
				appId={appId}
			/>
		</MetricGrid>
	);
}

/**
 * The Overview tab of /apps/$appId: quick stats across the sibling tabs, the
 * 30-day session summary, and a bounded tool preview with live widget previews. The
 * app identity header lives in the layout (`app-detail-layout.tsx`).
 */
export function AppOverviewPage() {
	const params = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const appId = params.appId ?? "";

	const detail = useQuery({
		...appDetailQueryOptions(appId),
		enabled: appId.length > 0,
	});
	const publicAddress = detail.data && signInFreeCatalogMcpAddress(detail.data);

	// Sibling-tab counters. Each degrades independently: a failed read renders
	// an em dash on its tile rather than blocking the overview.
	const adapters = useQuery({
		...appAdaptersListQueryOptions(appId),
		enabled: appId.length > 0 && !publicAddress,
	});
	const sources = useQuery({
		...contentSourcesQueryOptions(appId),
		enabled: appId.length > 0 && !publicAddress,
	});
	const range = useMemo(() => appAnalyticsRange(), []);
	const metrics = useQuery({
		...appMetricsQueryOptions(appId, range),
		enabled: appId.length > 0 && !publicAddress,
		retry: false,
		refetchOnWindowFocus: false,
	});

	const app = detail.data?.app ?? null;
	const tools = sortTools(detail.data?.tools ?? []);
	const previewTools = appOverviewToolPreview(tools);

	if (detail.isPending) {
		return (
			<div aria-hidden="true" className="grid gap-4">
				<Skeleton className="h-24 rounded-lg" />
				<Skeleton className="h-14 rounded-lg" />
				<Skeleton className="h-14 rounded-lg" />
			</div>
		);
	}
	if (detail.isError) {
		return (
			<LoadError
				title="App is unavailable"
				error={detail.error}
				onRetry={() => {
					void detail.refetch();
				}}
				retrying={detail.isFetching}
			/>
		);
	}
	if (!app) return null;
	if (publicAddress)
		return <AppLiveTools app={app} publicAddress={publicAddress} overview />;

	const enabledTools = tools.filter((tool) => tool.enabled !== false);
	const adapterRows = adapters.data?.data ?? null;
	const enabledAdapters =
		adapterRows?.filter((adapter) => adapter.enabled !== false) ?? null;
	const sourceRows = sources.data?.sources ?? null;

	return (
		<div className="grid gap-8">
			<AppLifecyclePanel app={app} />
			<AppOverviewSummary
				appId={appId}
				tools={{ enabled: enabledTools.length, total: tools.length }}
				adapters={
					adapterRows && enabledAdapters
						? { enabled: enabledAdapters.length, total: adapterRows.length }
						: null
				}
				contentSources={sourceRows?.length ?? null}
				sessions={metrics.data?.totalSessions ?? null}
				successRate={metrics.data?.successRate ?? null}
			/>

			<PageSection aria-labelledby="app-overview-tools-title">
				<AppTabHeader
					id="app-overview-tools-title"
					title="Tools"
					count={tools.length}
					description="Tools configured for this app. Open the full list to check permissions."
					actions={
						tools.length > 0 && (
							<Button
								size="sm"
								variant="outline"
								nativeButton={false}
								render={
									<RouterLink to="/apps/$appId/tools" params={{ appId }} />
								}
							>
								View all tools
							</Button>
						)
					}
				/>
				{tools.length === 0 && (
					<Empty appearance="quiet">
						<EmptyHeader>
							<EmptyMedia variant="icon">
								<Wrench size={20} />
							</EmptyMedia>
							<EmptyTitle>No tools yet</EmptyTitle>
							<EmptyDescription>
								Tools you add through the Tedix CLI or the app’s settings appear
								here.
							</EmptyDescription>
						</EmptyHeader>
					</Empty>
				)}
				{previewTools.length > 0 && (
					<Collection>
						{previewTools.map((tool) => (
							<AppToolRow
								key={tool.id}
								tool={tool}
								appSlug={app.slug}
								widgetHostOrigin={widgetOrigin(app)}
								showDescription={false}
							/>
						))}
					</Collection>
				)}
			</PageSection>
		</div>
	);
}

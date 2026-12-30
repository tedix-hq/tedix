/**
 * /apps/$appId layout: the app's identity header plus the sub-route tab strip.
 *
 * The layout owns the one identity read (`appDetailQueryOptions`) — the route loader
 * validates the id and throws `notFound()` on a missing app, so every tab
 * renders inside a proven app identity. Tabs are REAL sibling sub-routes, not
 * component state: `autoCodeSplitting` gives each tab its own lazy chunk,
 * which is what keeps the analytics/settings code out of the entry.
 */

import { useQuery } from "@tanstack/react-query";
import {
	Link,
	Outlet,
	useParams,
	useRouterState,
} from "@tanstack/react-router";
import { signInFreeCatalogMcpAddress } from "@/components/app-live-tools";
import { AppLogo } from "@/components/app-logo";
import {
	AppDetailFrame,
	AppDetailNotFound,
	AppDetailPending,
} from "@/components/app-detail-states";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Link as KumoLink } from "@/components/kumo/link";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { useIsOrganizationGateway } from "@/components/use-is-organization-gateway";
import { copyText } from "@/hooks/use-copy-text";
import { appDetailQueryOptions } from "@/lib/query-options/apps";

const APP_DETAIL_TABS = [
	{ value: "overview", label: "Overview", suffix: "" },
	{ value: "analytics", label: "Analytics", suffix: "/analytics" },
	{ value: "content", label: "Content", suffix: "/content" },
	{ value: "tools", label: "Tools", suffix: "/tools" },
	{ value: "settings", label: "Settings", suffix: "/settings" },
] as const;

type AppDetailTab = (typeof APP_DETAIL_TABS)[number]["value"];

/** A sign-in-free app keeps usage, content and settings under Advanced. */
const SIMPLE_APP_TABS = new Set<AppDetailTab>([
	"overview",
	"tools",
	"settings",
]);

function resolveAppDetailTab(pathname: string, appId: string): AppDetailTab {
	const basePath = `/apps/${appId}`;
	return (
		APP_DETAIL_TABS.find(
			(tab) => tab.suffix && pathname.startsWith(`${basePath}${tab.suffix}`),
		)?.value ?? "overview"
	);
}

function AppTabStrip({ appId, simple }: { appId: string; simple: boolean }) {
	const params = { appId };
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});
	const resolvedTab = resolveAppDetailTab(pathname, appId);
	const activeTab =
		simple && !SIMPLE_APP_TABS.has(resolvedTab) ? "settings" : resolvedTab;
	const tabs = simple
		? APP_DETAIL_TABS.filter((tab) => SIMPLE_APP_TABS.has(tab.value))
		: APP_DETAIL_TABS;

	return (
		<KumoTabs
			aria-label="App sections"
			variant="underline"
			value={activeTab}
			tabs={tabs.map((tab) => ({
				value: tab.value,
				label: simple && tab.value === "settings" ? "Advanced" : tab.label,
				nativeButton: false,
				render: (
					<Link
						to={`/apps/$appId${tab.suffix}`}
						params={params}
						preload="intent"
					/>
				),
			}))}
		/>
	);
}

export function AppDetailLayout() {
	// The generated route ID's trailing underscore keeps detail beside /apps.
	const { appId } = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const detail = useQuery(appDetailQueryOptions(appId));
	const app = detail.data?.app;
	const toolSourceId = detail.data?.openApiToolSourceAppId;
	const isGateway = useIsOrganizationGateway(
		detail.data?.catalogMcp ? null : (app ?? null),
	);

	if (detail.isPending) return <AppDetailPending />;

	const loadError = detail.isError ? (
		<LoadError
			title="App is unavailable"
			error={detail.error}
			onRetry={() => {
				void detail.refetch();
			}}
			retrying={detail.isFetching}
		/>
	) : null;

	if (!app)
		return loadError ? (
			<AppDetailFrame error={loadError} />
		) : (
			<AppDetailNotFound />
		);

	const copyId = async () => {
		if (await copyText(app.id)) toast.success("App ID copied");
		else toast.warning("The clipboard is unavailable");
	};

	return (
		<AppDetailFrame
			leading={
				<AppLogo
					id={app.slug}
					name={app.name}
					logoUrl={app.logoUrl}
					inheritedLogoUrl={app.inheritedLogoUrl}
					domain={app.primaryDomain}
					size="xl"
					decorative
				/>
			}
			title={app.name}
			description={
				isGateway
					? "Connect your AI tool here to use your organization's apps."
					: app.description
			}
			menuLabel="More app actions"
			menu={
				<DropdownMenuItem onClick={() => void copyId()}>
					Copy app ID
				</DropdownMenuItem>
			}
			tabs={
				<AppTabStrip
					appId={appId}
					simple={Boolean(
						detail.data && signInFreeCatalogMcpAddress(detail.data),
					)}
				/>
			}
			stickyTabs
		>
			{loadError}
			{toolSourceId && (
				<Alert>
					<AlertTitle>Imported tools</AlertTitle>
					<AlertDescription>
						<KumoLink href={`/apps/${toolSourceId}/tools`} variant="prose">
							Open imported tools
						</KumoLink>
						. New or changed tools wait for review before they become available.
					</AlertDescription>
				</Alert>
			)}
			<Outlet />
		</AppDetailFrame>
	);
}

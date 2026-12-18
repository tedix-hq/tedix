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
	type ErrorComponentProps,
	Link,
	Outlet,
	useParams,
	useRouter,
	useRouterState,
} from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { AppLogo } from "@/components/app-logo";
import { LoadError } from "@/components/kumo/alert";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Empty } from "@/components/kumo/empty";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { KumoTabs } from "@/components/kumo/tabs";
import { toast } from "@/components/kumo/toast";
import { useIsOrganizationGateway } from "@/components/use-is-organization-gateway";
import { copyText } from "@/hooks/use-copy-text";
import { orpcErrorCode } from "@/lib/orpc-error";
import { appDetailQueryOptions } from "@/lib/query-options/apps";

const APP_DETAIL_TABS = [
	{ value: "overview", label: "Overview", suffix: "" },
	{ value: "analytics", label: "Analytics", suffix: "/analytics" },
	{ value: "content", label: "Content", suffix: "/content" },
	{ value: "tools", label: "Tools", suffix: "/tools" },
	{ value: "settings", label: "Settings", suffix: "/settings" },
] as const;

type AppDetailTab = (typeof APP_DETAIL_TABS)[number]["value"];

function resolveAppDetailTab(pathname: string, appId: string): AppDetailTab {
	const basePath = `/apps/${appId}`;
	return (
		APP_DETAIL_TABS.find(
			(tab) => tab.suffix && pathname.startsWith(`${basePath}${tab.suffix}`),
		)?.value ?? "overview"
	);
}

function AppTabStrip({ appId }: { appId: string }) {
	const params = { appId };
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});
	const activeTab = resolveAppDetailTab(pathname, appId);

	return (
		<KumoTabs
			aria-label="App sections"
			variant="segmented"
			value={activeTab}
			tabs={APP_DETAIL_TABS.map((tab) => ({
				value: tab.value,
				label: tab.label,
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

function AppDetailFrame(
	props: Omit<ComponentProps<typeof DetailLayout>, "back">,
) {
	return (
		<DetailLayout
			width="lg"
			className="lg:[--section-rail-inset:3rem]"
			back={<PageBack render={<Link to="/apps" />}>Installed apps</PageBack>}
			{...props}
		/>
	);
}

export function AppDetailPending() {
	return <AppDetailFrame isPending leading={null} />;
}

const appNotFound = (
	<Empty
		appearance="inline"
		title="App not found"
		description="Choose an app from Installed apps."
	/>
);

export function AppDetailNotFound() {
	return <AppDetailFrame error={appNotFound} />;
}

export function AppDetailRouteError({ error, reset }: ErrorComponentProps) {
	const router = useRouter();
	if (orpcErrorCode(error) === "NOT_FOUND") return <AppDetailNotFound />;

	return (
		<AppDetailFrame
			error={
				<LoadError
					title="App is unavailable"
					error={error}
					onRetry={() => {
						reset();
						void router.invalidate();
					}}
				/>
			}
		/>
	);
}

export function AppDetailLayout() {
	// The generated route ID's trailing underscore keeps detail beside /apps.
	const { appId } = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const detail = useQuery(appDetailQueryOptions(appId));
	const app = detail.data?.app;
	const isGateway = useIsOrganizationGateway(app ?? null);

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

	if (!app) return <AppDetailFrame error={loadError ?? appNotFound} />;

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
			tabs={<AppTabStrip appId={appId} />}
			stickyTabs
		>
			{loadError}
			<Outlet />
		</AppDetailFrame>
	);
}

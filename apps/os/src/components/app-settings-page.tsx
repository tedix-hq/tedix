/**
 * /apps/$appId/settings — app configuration on one scrolling page under the
 * app detail tabs: the details form (with logo upload), MCP config display,
 * MCP OAuth settings, tedi assignments, config versions (create, publish,
 * activate), the effective configuration, secrets, and the name-confirmed
 * danger zone.
 *
 * The app record reads through the ONE generated entry
 * (`apps.getByIdWithTools`); every `apps.update` invalidates the apps domain
 * so the layout header and sibling tabs converge.
 *
 * Write affordances mirror the server gates: `apps:update` for the form and
 * MCP settings, `secrets:manage` for secret deletion. The delete additionally
 * requires an exact app-name confirmation in the danger zone.
 */

import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import type { App } from "@tedix/api-contract/schemas/app";
import { lazy, Suspense, useContext } from "react";
import { signInFreeCatalogMcpAddress } from "@/components/app-live-tools";
import { Link } from "@/components/kumo/link";
import { LoadingArea } from "@/components/loading-area";
import { AppGatewayMembership } from "@/components/app-gateway-membership";
import { AppConfigVersions } from "@/components/app-config-versions";
import { AppEffectiveConfig } from "@/components/app-effective-config";
import {
	AppTabHeader,
	AppTabLoading,
	AppTabError,
} from "./app-detail-tab-shared";
import { Grid } from "@/components/kumo/grid";
import { SettingsSection } from "@/components/kumo/page";
import { SettingsSectionLayout } from "@/components/settings-section-navigation";
import { useCanManageApps } from "@/lib/app-permissions";
import { appDetailQueryOptions } from "@/lib/query-options/apps";
import { errorMessage } from "@/lib/orpc-error";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { DangerZone } from "./app-danger-zone";
import { AppDetailsForm } from "./app-details-form";
import { SecretsSection } from "./app-secrets-section";
import {
	McpConfigDisplay,
	McpScopeSyncStatus,
	StaleReadNotice,
} from "./mcp-config-section";

const McpOAuthSettings = lazy(() =>
	import("@/components/app-mcp-oauth-settings").then((mod) => ({
		default: mod.McpOAuthSettings,
	})),
);

const AppTediAssignments = lazy(() =>
	import("@/components/app-tedi-assignments").then((mod) => ({
		default: mod.AppTediAssignments,
	})),
);

const AppAggregatedTedis = lazy(() =>
	import("@/components/app-aggregated-tedis").then((mod) => ({
		default: mod.AppAggregatedTedis,
	})),
);

/** A Code Mode gateway (or an app already exposing tedis) can expose tedis. */
function isGatewayApp(app: App): boolean {
	const mcpConfig = app.metadata?.mcpConfig as
		| { codeMode?: unknown; aggregateTedis?: unknown }
		| undefined;
	return (
		mcpConfig?.codeMode === true || Array.isArray(mcpConfig?.aggregateTedis)
	);
}

const APP_SETTINGS_SECTION_ITEMS = [
	["Gateway", "app-settings-gateway"],
	["Details", "app-settings-details"],
	["MCP & access", "app-settings-mcp"],
	["Tedis", "app-settings-tedis"],
	["Saved versions", "app-settings-config-versions"],
	["Current settings", "app-settings-effective-config"],
	["Secrets", "app-settings-secrets"],
	["Danger", "app-settings-danger"],
] as const;

// =============================================================================
// MAIN PAGE
// =============================================================================

export function AppSettingsPage() {
	const params = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const appId = params.appId ?? "";
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	if (agent) return <AgentAppSettings appId={appId} />;
	return <AppSettings appId={appId} />;
}

/** An agent opens Settings only for the test app, with its secrets read-only. */
function AgentAppSettings({ appId }: { appId: string }) {
	return (
		<Grid gap="none" className="gap-tedix-section">
			<AppTabHeader title="Settings" />
			<SecretsSection appId={appId} readOnly />
		</Grid>
	);
}

function AppSettings({ appId }: { appId: string }) {
	const canManage = useCanManageApps();

	const detail = useQuery({
		...appDetailQueryOptions(appId),
		enabled: appId.length > 0,
	});
	const app = detail.data?.app ?? null;
	const tools = detail.data?.tools ?? [];

	if (detail.isPending) {
		return (
			<SettingsSection heading="Settings">
				<AppTabLoading label="Loading app settings" />
			</SettingsSection>
		);
	}
	if (detail.isError && !detail.data) {
		return (
			<SettingsSection heading="Settings">
				<AppTabError title="App settings are unavailable" query={detail}>
					{errorMessage(detail.error, "The app settings could not be read.")}
				</AppTabError>
			</SettingsSection>
		);
	}
	if (!app) return null;
	const simple = Boolean(
		detail.data && signInFreeCatalogMcpAddress(detail.data),
	);

	return (
		<Grid gap="none" className="gap-tedix-section">
			<AppTabHeader
				title={simple ? "Advanced" : "Settings"}
				description={
					simple ? (
						<>
							Developer settings for this app. You don’t need them to use it in
							Chat. Also see its{" "}
							<Link href={`/apps/${appId}/analytics`} variant="prose">
								usage and audit trail
							</Link>{" "}
							and{" "}
							<Link href={`/apps/${appId}/content`} variant="prose">
								content sources
							</Link>
							.
						</>
					) : (
						"Manage this app, access and secrets."
					)
				}
			/>
			{detail.isError ? (
				<StaleReadNotice
					title="App settings could not be refreshed"
					error={detail.error}
					query={detail}
					before="Showing the settings last loaded"
					after="— they may be out of date."
				/>
			) : null}
			<SettingsSectionLayout
				key={appId}
				ariaLabel="App settings sections"
				items={APP_SETTINGS_SECTION_ITEMS}
			>
				<div id="app-settings-gateway" className="scroll-mt-24">
					<AppGatewayMembership appId={appId} canManage={canManage} />
				</div>
				<div id="app-settings-details" className="scroll-mt-24">
					<AppDetailsForm app={app} canManage={canManage} />
				</div>
				<div id="app-settings-mcp" className="scroll-mt-24 space-y-8">
					<McpConfigDisplay app={app} />
					<McpScopeSyncStatus appId={appId} canManage={canManage} />
					<Suspense fallback={<LoadingArea className="h-24" />}>
						<McpOAuthSettings
							appId={appId}
							mcpConfig={app.metadata?.mcpConfig}
							tools={tools}
							metadata={app.metadata}
							canManage={canManage}
						/>
					</Suspense>
				</div>
				<div id="app-settings-tedis" className="scroll-mt-24 space-y-8">
					<Suspense fallback={<LoadingArea className="h-24" />}>
						<AppTediAssignments appId={appId} />
					</Suspense>
					{isGatewayApp(app) ? (
						<Suspense fallback={<LoadingArea className="h-24" />}>
							<AppAggregatedTedis app={app} canManage={canManage} />
						</Suspense>
					) : null}
				</div>
				<AppConfigVersions key={appId} app={app} canManage={canManage} />
				<div id="app-settings-effective-config" className="scroll-mt-24">
					<AppEffectiveConfig key={appId} appId={appId} />
				</div>
				<div id="app-settings-secrets" className="scroll-mt-24">
					<SecretsSection appId={appId} />
				</div>
				<div id="app-settings-danger" className="scroll-mt-24">
					<DangerZone appId={appId} appName={app.name} canManage={canManage} />
				</div>
			</SettingsSectionLayout>
		</Grid>
	);
}

/**
 * /apps/$appId/tools — MCP tool and adapter configuration.
 *
 * Enable/disable toggles are optimistic on the GENERATED keys:
 * cancel → snapshot → setQueryData → rollback on error → invalidate on settle.
 * The settle invalidation also reaches the apps domain, because the Overview
 * tab renders the same tool rows through `apps.getByIdWithTools`.
 *
 * "Edit safety" on each row declares what a tool does (see
 * app-tool-safety-dialog.tsx); it is the only way to classify a tool whose
 * upstream server sends no annotations without calling the API directly.
 *
 * "Delete" removes a tool after a confirmation that names it. Only tools the
 * person added by hand can be deleted: a tool synced from an upstream MCP
 * server, an OpenAPI spec or a discovery document is created again by the next
 * sync, so those rows offer "Enabled" instead.
 *
 * Adapter rows also set fallback priority and remove the adapter (confirmed).
 * "Add adapter" opens a dialog that dry-runs the config before it can save.
 *
 * Write affordances render disabled without `apps:update` — mirroring the
 * server's `AUTHZ.toolsWrite`/`appsWrite` gates, never replacing them.
 *
 * Held upstream tool changes render above the inventory for members who can
 * change the app; the server refuses the diff to everyone else.
 *
 * Search and pagination are server-owned. The browser receives one narrow page
 * plus exact matched and unfiltered counts, so a large tool schema cannot turn
 * an inventory screen into an oversized response or an incomplete local search.
 */

import { useContext } from "react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { AppTabError, AppTabLoading } from "@/components/app-detail-tab-shared";
import {
	AppLiveTools,
	signInFreeCatalogMcpAddress,
} from "@/components/app-live-tools";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { useCanManageApps } from "@/lib/app-permissions";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { appDetailQueryOptions } from "@/lib/query-options/apps";
import { AppAdaptersSection } from "./app-adapters-section";
import { AppToolInventory } from "./app-tool-inventory";

export function AppToolsPage() {
	const params = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const appId = params.appId ?? "";
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const hasManagePermission = useCanManageApps();
	const canManage = !agent && hasManagePermission;
	const detail = useQuery({ ...appDetailQueryOptions(appId), enabled: !agent });
	if (!agent && detail.isPending)
		return <AppTabLoading label="Loading app tools" />;
	if (!agent && detail.isError)
		return <AppTabError title="App is unavailable" query={detail} />;
	const app = detail.data?.app;
	const publicAddress =
		!agent && detail.data && signInFreeCatalogMcpAddress(detail.data);
	const configuration = (
		<div className="grid gap-6">
			{!agent && <AppToolInventory appId={appId} canManage={canManage} />}
			<AppAdaptersSection appId={appId} canManage={canManage} />
		</div>
	);
	if (!publicAddress || !app) return configuration;
	return (
		<div className="grid gap-6">
			<AppLiveTools app={app} publicAddress={publicAddress} />
			<Collapsible>
				<CollapsibleDefaultTrigger className="group/disclosure">
					Advanced
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>{configuration}</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}

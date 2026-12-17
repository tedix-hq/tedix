import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { App } from "@tedix/api-contract/schemas/app";
import type { ReactNode } from "react";
import { toast } from "@/components/kumo/toast";
import { mcpEndpointUrl } from "@/components/app-widget-preview";
import { LoadError } from "@/components/kumo/alert";
import {
	AppTabLoading,
	AppTabError,
	AppTabDate,
} from "./app-detail-tab-shared";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { mcpServerStatusQueryOptions } from "@/lib/query-options/apps";
import { errorMessage } from "@/lib/orpc-error";

// =============================================================================
// MCP CONFIG DISPLAY
// =============================================================================

function McpConfigRow({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="flex min-w-0 justify-between gap-3">
			<Text as="span" role="body" tone="secondary" className="shrink-0">
				{label}
			</Text>
			{children}
		</div>
	);
}

export function McpConfigDisplay({ app }: { app: App }) {
	const mcpConfig = app.metadata?.mcpConfig;
	const endpoint = mcpEndpointUrl(app);

	return (
		<SettingsSection heading="Connection">
			<div className="grid gap-3 text-sm">
				<McpConfigRow label="Endpoint">
					<ClipboardText text={endpoint} className="min-w-0 max-w-full" />
				</McpConfigRow>
				<McpConfigRow label="Server name">
					<span className="min-w-0 wrap-anywhere text-right">
						{mcpConfig?.serverName ?? "Tedix MCP"}
					</span>
				</McpConfigRow>
				<McpConfigRow label="Access mode">
					<Badge variant="outline" className="shrink-0">
						{mcpConfig?.authMode ?? "public"}
					</Badge>
				</McpConfigRow>
				<McpConfigRow label="Tool timeout">
					<span className="min-w-0 wrap-anywhere text-right">
						{mcpConfig?.toolTimeout ?? 30000}ms
					</span>
				</McpConfigRow>
			</div>
		</SettingsSection>
	);
}

// =============================================================================
// MCP REGISTRATION AND SCOPE SYNC
// =============================================================================

export function McpScopeSyncStatus({
	appId,
	canManage,
}: {
	appId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const status = useQuery({
		...mcpServerStatusQueryOptions(appId),
		enabled: appId.length > 0,
	});
	const syncMutation = useMutation({
		mutationFn: () => osApi.mcpServer.syncScopes({ appId }),
		onSuccess: (result) => {
			if (result.synced) toast.success(result.message);
			else toast.error(result.message);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Scopes could not be synced.")),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: mcpServerStatusQueryOptions(appId).queryKey,
			}),
	});

	const data = status.data;
	// The Descope API strategy needs a registered server; protected resource
	// metadata does not, so the server would answer 400 for the former only.
	const needsRegistration =
		data !== undefined &&
		data.scopeSyncStrategy === "descope-api" &&
		!data.registered;
	const syncDisabledReason = !canManage
		? APPS_MANAGE_DENIED_REASON
		: needsRegistration
			? "Register this app's MCP server before syncing scopes."
			: null;

	return (
		<SettingsSection heading="Registration and scopes">
			{status.isPending ? (
				<AppTabLoading label="Loading MCP registration status" />
			) : data === undefined ? (
				<AppTabError title="MCP status is unavailable" query={status}>
					{errorMessage(status.error, "The MCP status could not be read.")}
				</AppTabError>
			) : (
				<div className="grid gap-3 text-sm">
					<McpConfigRow label="Registered">
						<Badge
							variant={data.registered ? "outline" : "secondary"}
							className="shrink-0"
						>
							{data.registered ? "Registered" : "Not registered"}
						</Badge>
					</McpConfigRow>
					<McpConfigRow label="Sync strategy">
						<span className="min-w-0 wrap-anywhere text-right">
							{data.scopeSyncStrategy}
						</span>
					</McpConfigRow>
					<McpConfigRow label="Last synced">
						{data.lastSyncedAt ? (
							<AppTabDate value={data.lastSyncedAt} />
						) : (
							<span>Never</span>
						)}
					</McpConfigRow>
					{data.lastSyncError ? (
						<div role="alert" className="text-kumo-danger wrap-anywhere">
							Last sync failed: {data.lastSyncError}
						</div>
					) : null}
					<div className="flex flex-wrap items-center gap-3">
						<Button
							variant="secondary"
							disabled={syncDisabledReason !== null || syncMutation.isPending}
							onClick={() => syncMutation.mutate()}
						>
							{syncMutation.isPending ? "Syncing scopes…" : "Sync scopes"}
						</Button>
						{syncDisabledReason ? (
							<Text as="span" role="body" tone="secondary">
								{syncDisabledReason}
							</Text>
						) : null}
					</div>
				</div>
			)}
		</SettingsSection>
	);
}

// =============================================================================
// STALE READ NOTICE
// =============================================================================

type StaleReadQuery = {
	isFetching: boolean;
	dataUpdatedAt: number;
	refetch: () => Promise<unknown>;
};

/**
 * A failed refresh keeps the last cached read on screen, marked with when it
 * loaded — the rows are no longer verified current and a cold failure would
 * have nothing to show. `before`/`after` bracket the load timestamp.
 */
export function StaleReadNotice({
	title,
	error,
	query,
	before,
	after,
}: {
	title: string;
	error: unknown;
	query: StaleReadQuery;
	before: ReactNode;
	after?: ReactNode;
}) {
	return (
		<LoadError
			title={title}
			error={error}
			onRetry={() => query.refetch()}
			retrying={query.isFetching}
			help={
				<>
					{before}{" "}
					<AppTabDate value={new Date(query.dataUpdatedAt).toISOString()} />
					{after ? ` ${after}` : null}
				</>
			}
		/>
	);
}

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
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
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

const ACCESS_LABELS = {
	public: "Open to anyone",
	authenticated: "Sign-in required",
	hybrid: "Set for each tool",
	"proxy-target": "Checked by the connected service",
};

export function McpConfigDisplay({ app }: { app: App }) {
	const mcpConfig = app.metadata?.mcpConfig;
	const endpoint = mcpEndpointUrl(app);
	const seconds = (mcpConfig?.toolTimeout ?? 30000) / 1000;

	return (
		<SettingsSection
			heading="Connect from other AI tools"
			description="Other AI tools reach this app through MCP. Copy the address below into the tool you want to connect."
		>
			<div className="grid gap-3 type-tedix-body">
				<McpConfigRow label="Address (MCP endpoint)">
					<ClipboardText text={endpoint} className="min-w-0 max-w-full" />
				</McpConfigRow>
				<McpConfigRow label="Server name">
					<span className="min-w-0 wrap-anywhere text-right">
						{mcpConfig?.serverName ?? "Tedix MCP"}
					</span>
				</McpConfigRow>
				<McpConfigRow label="Who can use the tools">
					<Badge variant="outline" className="shrink-0">
						{ACCESS_LABELS[mcpConfig?.authMode ?? "public"]}
					</Badge>
				</McpConfigRow>
				<McpConfigRow label="Time limit for each tool">
					<span className="min-w-0 wrap-anywhere text-right">
						{seconds} {seconds === 1 ? "second" : "seconds"}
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
			toast.error(
				errorMessage(error, "Permissions could not be updated. Try again."),
			),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: mcpServerStatusQueryOptions(appId).queryKey,
			}),
	});

	const data = status.data;
	// Only the Descope API strategy requires a registered server.
	const needsRegistration =
		data !== undefined &&
		data.scopeSyncStrategy === "descope-api" &&
		!data.registered;
	const syncDisabledReason = !canManage
		? APPS_MANAGE_DENIED_REASON
		: needsRegistration
			? "Register this app for sign-in before updating its permissions."
			: null;

	return (
		<SettingsSection
			heading="Sign-in and permissions"
			description="Keeps the permissions people approve at sign-in the same as the ones this app's tools need."
		>
			{status.isPending ? (
				<AppTabLoading label="Loading sign-in and permissions" />
			) : data === undefined ? (
				<AppTabError
					title="Could not load sign-in and permissions"
					query={status}
				>
					{errorMessage(status.error, "Try again in a moment.")}
				</AppTabError>
			) : (
				<div className="grid gap-3 type-tedix-body">
					<McpConfigRow label="Registered for sign-in">
						<Badge
							variant={data.registered ? "outline" : "secondary"}
							className="shrink-0"
						>
							{data.registered ? "Yes" : "Not yet"}
						</Badge>
					</McpConfigRow>
					<McpConfigRow label="Permissions last updated">
						{data.lastSyncedAt ? (
							<AppTabDate value={data.lastSyncedAt} />
						) : (
							<span>Never</span>
						)}
					</McpConfigRow>
					{data.lastSyncError ? (
						<div role="alert" className="text-kumo-danger wrap-anywhere">
							The last update failed: {data.lastSyncError}
						</div>
					) : null}
					<div className="flex flex-wrap items-center gap-3">
						<Button
							variant="secondary"
							disabled={syncDisabledReason !== null || syncMutation.isPending}
							onClick={() => syncMutation.mutate()}
						>
							{syncMutation.isPending
								? "Updating permissions…"
								: "Update permissions"}
						</Button>
						{syncDisabledReason ? (
							<Text as="span" role="body" tone="secondary">
								{syncDisabledReason}
							</Text>
						) : null}
					</div>
					<Collapsible>
						<CollapsibleDefaultTrigger>Advanced</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<McpConfigRow label="How permissions are updated">
								<span className="min-w-0 wrap-anywhere text-right">
									{data.scopeSyncStrategy}
								</span>
							</McpConfigRow>
						</CollapsibleDefaultContent>
					</Collapsible>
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

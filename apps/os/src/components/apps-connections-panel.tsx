import type { UserConnection } from "@tedix/api-contract/schemas/connections";
import { Plugs } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { AppChip } from "@/components/app-chip";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import { IconFrame } from "@/components/kumo/icon-frame";
import {
	Collection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	CONNECTIONS_LIMIT,
	connectionFailureMessage,
	connectionTone,
	grantedScopesLabel,
	uncheckedConnectionsMessage,
} from "@/components/apps-page-model";
import {
	DisconnectConnectionDialog,
	type DisconnectConnectionTarget,
} from "@/components/connections-disconnect-dialog";
import { ListEmpty, ListState } from "@/components/list-state";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { startOauthConnect } from "@/lib/connections-actions";
import { useDisconnectConnection } from "@/lib/connections-hooks";
import {
	CONNECTIONS_MANAGE_DENIED_REASON,
	effectiveConnectionScope,
	PERSONAL_OAUTH_MANAGE_DENIED_REASON,
	useCanManageConnections,
	useCanManagePersonalOauthConnections,
} from "@/lib/connections-permissions";
import {
	connectionProvidersQueryOptions,
	userConnectionsQueryOptions,
} from "@/lib/query-options/connections";
import { errorMessage } from "@/lib/orpc-error";
import {
	useOsFormattingPreferences,
	formatCount,
	sentenceCase,
} from "@/lib/format";

export function ConnectionRow({
	connection,
	action,
}: {
	connection: UserConnection;
	/** Optional trailing affordances (reconnect/disconnect) on manage surfaces. */
	action?: ReactNode;
}) {
	return (
		<li className="flex min-h-14 items-center gap-3 rounded-lg px-4 py-3">
			<IconFrame>
				<Plugs size={18} />
			</IconFrame>
			<span className="grid min-w-0 flex-1 gap-1">
				<span className="flex flex-wrap items-center gap-2">
					<AppChip tone={connectionTone(connection.status)}>
						{sentenceCase(connection.status)}
					</AppChip>
					<Text as="span" role="label" tone="secondary">
						{connection.tokenScope === "tenant"
							? "org-shared credential"
							: "personal credential"}
					</Text>
				</span>
				<Text as="strong" weight="medium" truncate>
					{connection.providerName}
				</Text>
				<Text as="span" role="label" tone="secondary">
					{grantedScopesLabel(connection)}
					{connection.connectedByEmail
						? ` · connected by ${connection.connectedByEmail}`
						: ""}
				</Text>
			</span>
			{action ? (
				<span className="flex shrink-0 items-center gap-2">{action}</span>
			) : null}
		</li>
	);
}

export function ConnectionsEmpty() {
	return (
		<ListEmpty
			icon={<Plugs size={20} />}
			title="No connections granted yet"
			description="Connect an app's account from Connections. Apps that need one show as setup needed until then."
		/>
	);
}

export function ConnectionsPanel({
	catalogAction = false,
	contextNote,
	manage = false,
}: {
	/**
	 * Offer the canonical provider catalog from a contextual surface such as a
	 * Workspace. The catalog owns consent and credential scope; this panel never
	 * fabricates a resource binding or copies a token into the current document.
	 */
	catalogAction?: boolean;
	contextNote?: string;
	/**
	 * Render the connect/disconnect affordances (Apps page). The Canvas rail
	 * mount stays read-only. The connect/disconnect flows are shared
	 * with the admin connections page.
	 */
	manage?: boolean;
}) {
	useOsFormattingPreferences();
	const connections = useQuery({
		...userConnectionsQueryOptions(),
		staleTime: 60_000,
	});
	// Provider metadata (connection type, supported scopes) backs the
	// reconnect affordance; read only on the manage surface.
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		staleTime: 60_000,
		enabled: manage,
	});
	const canManageOrganizationConnections = useCanManageConnections();
	const canManagePersonalOauthConnections =
		useCanManagePersonalOauthConnections();
	const [reconnecting, setReconnecting] = useState<Pick<
		UserConnection,
		"appId" | "tokenScope"
	> | null>(null);
	const [reconnectError, setReconnectError] = useState<string | null>(null);
	const [disconnectTarget, setDisconnectTarget] =
		useState<DisconnectConnectionTarget | null>(null);
	const disconnectMutation = useDisconnectConnection({
		onSuccess: () => setDisconnectTarget(null),
	});
	const shownConnections = (connections.data?.data ?? []).slice(
		0,
		CONNECTIONS_LIMIT,
	);

	const unchecked = connections.data?.unchecked ?? [];

	const rowActions = (connection: UserConnection): ReactNode => {
		if (!manage) return null;
		const provider = providers.data?.data.find(
			(candidate) => candidate.appId === connection.appId,
		);
		const isPersonalOauth =
			connection.tokenScope === "user" && provider?.connectionType === "oauth";
		const canManage = isPersonalOauth
			? canManagePersonalOauthConnections
			: canManageOrganizationConnections;
		const manageDeniedReason = isPersonalOauth
			? PERSONAL_OAUTH_MANAGE_DENIED_REASON
			: CONNECTIONS_MANAGE_DENIED_REASON;
		return (
			<>
				{provider?.connectionType === "oauth" && (
					<Button
						size="sm"
						variant="outline"
						disabled={!canManage || reconnecting !== null}
						loading={
							reconnecting?.appId === connection.appId &&
							reconnecting.tokenScope === connection.tokenScope
						}
						title={canManage ? undefined : manageDeniedReason}
						onClick={async () => {
							setReconnectError(null);
							setReconnecting(connection);
							try {
								await startOauthConnect({
									appId: connection.appId,
									effectiveScope: effectiveConnectionScope(
										provider,
										connection.tokenScope,
									),
									registrationMode: provider.registrationMode,
								});
							} catch (error) {
								setReconnectError(
									errorMessage(error, "Could not open the connection window"),
								);
							} finally {
								setReconnecting(null);
							}
						}}
					>
						Reconnect
					</Button>
				)}
				<Button
					size="sm"
					variant="ghost"
					className="text-kumo-danger hover:text-kumo-danger"
					disabled={
						!canManage ||
						(disconnectMutation.isPending &&
							disconnectTarget?.appId === connection.appId)
					}
					title={canManage ? undefined : manageDeniedReason}
					onClick={() =>
						setDisconnectTarget({
							appId: connection.appId,
							providerName: connection.providerName,
							tokenScope: connection.tokenScope,
						})
					}
				>
					Disconnect
				</Button>
			</>
		);
	};
	const connectionRows = shownConnections.map((connection) => (
		<ConnectionRow
			key={`${connection.appId}:${connection.tokenScope}`}
			connection={connection}
			action={rowActions(connection)}
		/>
	));

	return (
		<div className="grid gap-3" data-connections-panel>
			{manage ? (
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Connected accounts</SectionTitle>
						<SectionDescription>
							Accounts your installed apps can use.
						</SectionDescription>
					</SectionHeading>
					{connections.data ? (
						<Badge variant="outline">{shownConnections.length}</Badge>
					) : null}
				</SectionHeader>
			) : (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<SectionEyebrow
						title="Connected accounts"
						count={connections.data ? shownConnections.length : undefined}
					/>
					{catalogAction ? (
						<Button
							render={<KumoLink href="/account/connections?status=all" />}
							size="sm"
						>
							Connect app
						</Button>
					) : null}
				</div>
			)}
			{contextNote ? (
				<Alert variant="info">
					<AlertDescription>{contextNote}</AlertDescription>
				</Alert>
			) : null}
			{unchecked.length > 0 && (
				<Alert variant="warning">
					<AlertDescription>
						{uncheckedConnectionsMessage(unchecked)}
					</AlertDescription>
				</Alert>
			)}
			{manage && reconnectError && (
				<Alert variant="destructive">
					<AlertDescription>{reconnectError}</AlertDescription>
				</Alert>
			)}
			{manage && disconnectMutation.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						{errorMessage(
							disconnectMutation.error,
							"The credential could not be removed.",
						)}
					</AlertDescription>
				</Alert>
			)}
			<ListState
				query={connections}
				label="connections"
				rows={2}
				errorHelp={connectionFailureMessage(Boolean(contextNote))}
				isEmpty={shownConnections.length === 0 && unchecked.length === 0}
				empty={<ConnectionsEmpty />}
			>
				{manage ? (
					<Collection aria-label="Connected accounts">
						{connectionRows}
					</Collection>
				) : (
					<ul className="m-0 grid list-none gap-1 p-0">{connectionRows}</ul>
				)}
				{(connections.data?.data.length ?? 0) > CONNECTIONS_LIMIT && (
					<Text role="body" tone="secondary" className="m-0">
						Showing the first {CONNECTIONS_LIMIT} of{" "}
						{formatCount(connections.data?.data.length ?? 0)} connections.
					</Text>
				)}
			</ListState>
			{manage && (
				<Text as="p" role="body" tone="secondary" className="m-0">
					<KumoLink href="/account/connections">
						Manage all connections
					</KumoLink>{" "}
					— connect your accounts; organization admins can also manage shared
					credentials and API keys.
				</Text>
			)}
			{manage && (
				<DisconnectConnectionDialog
					target={disconnectTarget}
					isPending={disconnectMutation.isPending}
					error={disconnectMutation.error}
					onCancel={() => setDisconnectTarget(null)}
					onConfirm={(target) =>
						disconnectMutation.mutate({
							appId: target.appId,
							providerName: target.providerName,
							tokenScope: target.tokenScope,
						})
					}
				/>
			)}
		</div>
	);
}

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
	CONNECTIONS_UNAVAILABLE_MESSAGE,
	connectionTone,
	grantedScopesLabel,
	uncheckedConnectionsMessage,
} from "@/components/apps-page-model";
import {
	DisconnectConnectionDialog,
	type DisconnectConnectionTarget,
} from "@/components/connections-disconnect-dialog";
import { ListEmpty, ListState } from "@/components/list-state";
import { StoredAccounts } from "@/components/stored-accounts";
import { startOauthConnect } from "@/lib/connections-actions";
import { useDisconnectConnection } from "@/lib/connections-hooks";
import {
	CONNECTIONS_MANAGE_DENIED_REASON,
	effectiveConnectionScope,
	PERSONAL_CONNECTION_MANAGE_DENIED_REASON,
	useCanManageConnections,
	useCanManagePersonalConnections,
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
	/** Optional trailing affordances (reconnect/disconnect). */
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

/**
 * The recorded accounts. Checking them all takes seconds, so the live status,
 * with reconnect and disconnect, is read only when someone asks for it.
 */
export function ConnectionsPanel({
	hideWhenEmpty,
}: {
	hideWhenEmpty: boolean;
}) {
	const [checking, setChecking] = useState(false);
	if (checking) return <CheckedConnections />;
	return (
		<StoredAccounts hideWhenEmpty={hideWhenEmpty}>
			<Button
				className="justify-self-start"
				size="sm"
				variant="outline"
				onClick={() => setChecking(true)}
			>
				Check accounts
			</Button>
		</StoredAccounts>
	);
}

/** The accounts of installed apps, checked now, with reconnect and disconnect. */
function CheckedConnections() {
	useOsFormattingPreferences();
	const connections = useQuery({
		...userConnectionsQueryOptions(),
		staleTime: 60_000,
	});
	// Provider metadata (connection type, supported scopes) backs the
	// reconnect affordance.
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		staleTime: 60_000,
	});
	const canManageOrganizationConnections = useCanManageConnections();
	const canManagePersonalConnections = useCanManagePersonalConnections();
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
		const provider = providers.data?.data.find(
			(candidate) => candidate.appId === connection.appId,
		);
		const personal = connection.tokenScope === "user";
		const canManage = personal
			? canManagePersonalConnections
			: canManageOrganizationConnections;
		const manageDeniedReason = personal
			? PERSONAL_CONNECTION_MANAGE_DENIED_REASON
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
			{unchecked.length > 0 && (
				<Alert variant="warning">
					<AlertDescription>
						{uncheckedConnectionsMessage(unchecked)}
					</AlertDescription>
				</Alert>
			)}
			{reconnectError && (
				<Alert variant="destructive">
					<AlertDescription>{reconnectError}</AlertDescription>
				</Alert>
			)}
			{disconnectMutation.isError && (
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
				errorHelp={CONNECTIONS_UNAVAILABLE_MESSAGE}
				isEmpty={shownConnections.length === 0 && unchecked.length === 0}
				empty={<ConnectionsEmpty />}
			>
				<Collection aria-label="Connected accounts">
					{connectionRows}
				</Collection>
				{(connections.data?.data.length ?? 0) > CONNECTIONS_LIMIT && (
					<Text role="body" tone="secondary" className="m-0">
						Showing the first {CONNECTIONS_LIMIT} of{" "}
						{formatCount(connections.data?.data.length ?? 0)} connections.
					</Text>
				)}
			</ListState>
			<Text as="p" role="body" tone="secondary" className="m-0">
				<KumoLink href="/account/connections">Manage all connections</KumoLink>{" "}
				— connect your accounts; organization admins can also manage shared
				credentials and API keys.
			</Text>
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
		</div>
	);
}

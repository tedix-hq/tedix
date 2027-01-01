import { OsRouterLink } from "@/components/kumo/link-provider";
import { OS_COPY } from "@/shared/os-copy";
/**
 * Admin › Connections
 *
 * Organization connections and My accounts on the `connections` oRPC
 * contract. Both scopes render the same `AccountList`: OAuth providers
 * (Connect → session-broker handoff → Descope Vault) and API-key providers
 * (Connect → key form → Descope AIH Token Vault) share one row anatomy and one
 * status vocabulary; only the owner differs.
 *
 * Section access is gated once by the /admin layout; the page itself is
 * readable with `apps:read`. Personal OAuth uses that same member permission,
 * because the API writes only the caller's own subject-bound token. Shared
 * credentials, tenant OAuth, and API keys still gate on `integrations:manage`.
 * Rendering an enabled control whose call the API refuses is the same class of
 * untruth as showing a permission no guard evaluates.
 *
 * The connect/disconnect flows are shared with the Apps page panel.
 */

import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import {
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { Info, Plugs } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SearchInput } from "@/components/kumo/search-input";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import {
	type ConnectionsTab,
	ConnectionsTabs,
	ConnectionStatusSelect,
} from "@/components/connections-tabs";
import { AccountList } from "@/components/account-list";
import { canAccessAdminSection } from "@/components/admin-layout";
import {
	accountLabel as accountDisplayLabel,
	accountStatus,
	friendlyProviderName,
	groupAccounts,
} from "@/components/account-list-model";
import { ProviderAuditPanel } from "@/components/provider-audit-panel";
import { ConnectionAccountAccess } from "@/components/connection-account-access";
import {
	DisconnectConnectionDialog,
	type DisconnectConnectionTarget,
} from "@/components/connections-disconnect-dialog";
import { ListNoMatches, ListEmpty, ListState } from "@/components/list-state";
import {
	connectionsAccountTarget,
	type AdminConnectionsSearch,
} from "@/lib/admin-connections-search";
import {
	startOauthConnect,
	startNamedOauthConnect,
} from "@/lib/connections-actions";
import { osApi } from "@/lib/api";
import { isLocalSession } from "@/lib/local-inference";
import { useDisconnectConnection } from "@/lib/connections-hooks";
import {
	effectiveConnectionScope,
	CONNECTIONS_MANAGE_DENIED_REASON,
	PERSONAL_CONNECTION_MANAGE_DENIED_REASON,
	useCanAuditProviderSettings,
	useCanManageConnections,
	useCanBindPersonalAccounts,
	useCanManagePersonalConnections,
} from "@/lib/connections-permissions";
import { connectionAccountMode } from "@tedix/api-contract/utils/connection-account-mode";
import {
	connectionsOverviewQueryOptions,
	connectionsPageInput,
} from "@/lib/query-options/connections";
import { storedAccountsQueryOptions } from "@/lib/stored-accounts";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { NetworkBoundarySection } from "@/components/network-boundary-section";
import { ConnectionsStatusSummary } from "@/components/connections-status-summary";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { PageSection } from "@/components/kumo/page";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useConnectionsWebMcp } from "@/components/use-connections-webmcp";
import { AddMcpServerDialog } from "@/components/connections-add-mcp-dialog";
import { ManageCustomServers } from "@/components/connections-custom-providers-dialog";
import { ApiKeyConnectDialog } from "@/components/connections-api-key-dialog";
import { RenamePersonalAccountDialog } from "@/components/connections-rename-account-dialog";
import {
	PendingConnectDialog,
	type PendingConnect,
} from "@/components/connections-pending-connect-dialog";
import {
	connectionInventoryCountLabel,
	filterAccountRows,
} from "@/components/connections-account-filters";
import { renderAccountGrants } from "@/components/connections-account-grants";
import { useConnectionAccountMutations } from "@/components/use-connection-account-mutations";
import { useConnectionServiceHealth } from "@/components/use-connection-service-health";
import { useConnectionSetupLink } from "@/components/use-connection-setup-link";
import { useMcpServerSetupLink } from "@/components/use-mcp-server-setup-link";

export function AdminConnectionsPage({
	search,
	onSearchChange,
	scope = "organization",
}: {
	scope?: "organization" | "personal";
	search: AdminConnectionsSearch;
	onSearchChange: (next: Partial<AdminConnectionsSearch>) => void;
}) {
	const local = isLocalSession();
	const canManageConnections = useCanManageConnections();
	const canAuditProviderSettings = useCanAuditProviderSettings();
	const canBindPersonalAccounts = useCanBindPersonalAccounts();
	const canManagePersonalConnections = useCanManagePersonalConnections();
	const canManageScope = (tokenScope: "tenant" | "user") =>
		tokenScope === "user" ? canManagePersonalConnections : canManageConnections;
	const queryClient = useQueryClient();
	const operationalContext = useOsOperationalContext();
	const { q, status: statusFilter } = search;
	const target = connectionsAccountTarget(search);
	const { providerId } = target;
	const authority = operationalContext.data?.authority;
	const connectionTabs: ConnectionsTab[] =
		authority && canAccessAdminSection(authority)
			? [
					"organization",
					"personal",
					...(canManageConnections ? (["access"] as const) : []),
				]
			: ["personal"];
	const showAccess =
		search.view === "access" &&
		scope === "organization" &&
		canManageConnections;
	const activeTab: ConnectionsTab = showAccess ? "access" : scope;

	const serverSetup = useMcpServerSetupLink({
		search,
		enabled: scope === "organization" && canManageConnections,
		onSearchChange,
	});

	const providersQuery = useQuery(
		connectionsOverviewQueryOptions({
			...connectionsPageInput(scope),
			...target,
		}),
	);
	// Checking every sign-in takes seconds, so the accounts are listed first. A
	// setup link acts on one account's state, so it waits for the check.
	const uncheckedQuery = useInfiniteQuery({
		...storedAccountsQueryOptions(scope),
		enabled: providersQuery.isPending && !providerId,
	});
	const firstCheck =
		!providerId &&
		providersQuery.isPending &&
		Boolean(uncheckedQuery.data?.rows.length);
	const recordedRows = firstCheck ? (uncheckedQuery.data?.rows ?? []) : [];
	// Until the check, a personal sign-in that may be one of the named accounts
	// below would be listed twice.
	const inventory =
		providersQuery.data?.rows ??
		recordedRows.filter(
			(row) =>
				row.scope === "tenant" ||
				row.connectionInstanceId ||
				row.hasStoredGrant !== undefined ||
				!recordedRows.some(
					(other) =>
						other.connectionInstanceId &&
						other.provider.appId === row.provider.appId,
				),
		);
	const providers = [
		...new Map(
			inventory.map((row) => [row.provider.appId, row.provider]),
		).values(),
	];

	// ---------------------------------------------------------------------------
	// Connection / disconnect state
	// ---------------------------------------------------------------------------
	const [connectingAppId, setConnectingAppId] = useState<string | null>(null);
	const [apiKeyFlowAppId, setApiKeyFlowAppId] = useState<string | null>(null);
	const [apiKeyFlowScope, setApiKeyFlowScope] = useState<"tenant" | "user">(
		"tenant",
	);
	const [disconnectTarget, setDisconnectTarget] =
		useState<DisconnectConnectionTarget | null>(null);
	/** Action failures render as an inline alert; successes raise a toast. */
	const [reviewedProvider, setReviewedProvider] =
		useState<ConnectionProvider | null>(null);
	const [pendingConnect, setPendingConnect] = useState<PendingConnect | null>(
		null,
	);
	const canConfirmConnect =
		pendingConnect !== null && canManageScope(pendingConnect.scope);
	const [actionError, setActionError] = useState<string | null>(null);
	const [addMcpOpen, setAddMcpOpen] = useState(false);
	const [accountEditor, setAccountEditor] = useState<{
		providerId: string;
		id: string;
		initialLabel: string;
	} | null>(null);
	const {
		accountMutation,
		bindMutation,
		accessCheckMutation,
		accountModeMutation,
		storeApiKeyMutation,
	} = useConnectionAccountMutations({
		scope,
		setActionError,
		onAccountRenamed: () => setAccountEditor(null),
		onApiKeySaved: () => setApiKeyFlowAppId(null),
	});
	const { serviceHealthByApp, handleCheckService } =
		useConnectionServiceHealth();

	// ---------------------------------------------------------------------------
	// One list for both owners: filter exact rows, then group by provider.
	// ---------------------------------------------------------------------------
	const accountScope = scope === "organization" ? "tenant" : "user";
	const canManageAccounts = canManageScope(accountScope);
	const canManageRow = (row: ConnectionInventoryRow) =>
		canManageScope(row.scope);
	const deniedReason = (row: ConnectionInventoryRow) =>
		row.scope === "user"
			? PERSONAL_CONNECTION_MANAGE_DENIED_REASON
			: CONNECTIONS_MANAGE_DENIED_REASON;
	const filteredAccounts = filterAccountRows(inventory, q, statusFilter);
	const accountGroups = groupAccounts(inventory);
	const totalFiltered = filteredAccounts.length;
	const checkTarget =
		search.check &&
		inventory.find(
			(row) =>
				row.provider.appId === search.check &&
				row.scope === accountScope &&
				row.connectionInstanceId === search.connectionInstanceId,
		);
	const checkStatus =
		checkTarget && accountStatus(checkTarget, providersQuery.isFetching);

	// ---------------------------------------------------------------------------
	// Review a setup deep link before opening consent or replacing a credential.
	// ---------------------------------------------------------------------------
	useConnectionSetupLink({
		search: search.check ? { ...search, connect: undefined } : search,
		inventory,
		setActionError,
		setReviewedProvider,
		setPendingConnect,
	});

	// ---------------------------------------------------------------------------
	// Mutations
	// ---------------------------------------------------------------------------
	const disconnectMutation = useDisconnectConnection({
		onSuccess: () => {
			setDisconnectTarget(null);
			setActionError(null);
		},
	});
	useEffect(() => {
		if (disconnectMutation.isError) {
			setActionError(
				errorMessage(
					disconnectMutation.error,
					"Could not disconnect this account. Try again.",
				),
			);
		}
	}, [disconnectMutation.isError, disconnectMutation.error]);

	// ---------------------------------------------------------------------------
	// Connect handler
	// ---------------------------------------------------------------------------
	const canAddAccount = (provider: ConnectionProvider) =>
		canManageAccounts &&
		provider.referencedByOrg &&
		connectionAccountMode(provider).mode === "multiple";
	const handleAddPersonalAccount = (provider: ConnectionProvider) => {
		if (canAddAccount(provider)) connectNamedAccount(provider);
	};
	const connectNamedAccount = (
		provider: ConnectionProvider,
		options?: Pick<
			Parameters<typeof startNamedOauthConnect>[0],
			"label" | "scopes" | "prepare"
		>,
	) => {
		if (connectingAppId) return;
		setConnectingAppId(provider.appId);
		setActionError(null);
		void startNamedOauthConnect({
			appId: provider.appId,
			effectiveScope: accountScope,
			...options,
		})
			.catch((error: unknown) => {
				setActionError(
					errorMessage(error, "Could not connect another account"),
				);
			})
			.finally(() => {
				setConnectingAppId(null);
				void queryClient.invalidateQueries({
					queryKey: osQueryKeys.connections(),
				});
			});
	};
	const handleConnect = (
		appId: string,
		connectionType: "oauth" | "api_key",
		tokenScope?: "tenant" | "user",
		connectionInstanceId?: string,
		requestedScopes?: string[],
	) => {
		const provider =
			inventory.find((row) => row.provider.appId === appId)?.provider ??
			(reviewedProvider?.appId === appId ? reviewedProvider : null);
		if (!canManageScope(tokenScope ?? "tenant")) return;
		if (connectionType === "api_key") {
			storeApiKeyMutation.reset();
			setApiKeyFlowAppId(appId);
			setApiKeyFlowScope(tokenScope ?? "tenant");
			return;
		}

		setConnectingAppId(appId);
		void startOauthConnect({
			appId,
			effectiveScope: effectiveConnectionScope(
				provider ?? undefined,
				tokenScope,
			),
			registrationMode: provider?.registrationMode,
			connectionInstanceId,
			...(requestedScopes?.length ? { scopes: requestedScopes } : {}),
		})
			.then(() => {
				setConnectingAppId(null);
				setActionError(null);
			})
			.catch((error: unknown) => {
				setConnectingAppId(null);
				setActionError(
					errorMessage(error, "Could not open the connection window"),
				);
			})
			.finally(() => {
				void queryClient.invalidateQueries({
					queryKey: osQueryKeys.connections(),
				});
			});
	};

	const apiKeyFlowProvider = apiKeyFlowAppId
		? (providers.find((p) => p.appId === apiKeyFlowAppId) ??
			(reviewedProvider?.appId === apiKeyFlowAppId ? reviewedProvider : null))
		: null;

	useConnectionsWebMcp(scope, (action, row) => {
		if (
			pendingConnect ||
			disconnectTarget ||
			apiKeyFlowAppId ||
			connectingAppId ||
			disconnectMutation.isPending
		)
			return false;
		if (!canManageRow(row)) return false;
		if (action === "connect") {
			setReviewedProvider(row.provider);
			setPendingConnect(row);
		} else
			setDisconnectTarget({
				appId: row.provider.appId,
				providerName: row.provider.name,
				tokenScope: row.scope,
				connectionInstanceId: row.connectionInstanceId,
			});
		return true;
	});

	// ---------------------------------------------------------------------------
	// Render
	// ---------------------------------------------------------------------------
	return (
		<PageShell
			title={OS_COPY.navigation.connections}
			announceDescription
			description={
				showAccess
					? local
						? "Choose which agents can use each connected account."
						: "Choose who can use each account your organization shares."
					: scope === "organization"
						? local
							? "Manage accounts connected to Tedix on this Mac."
							: "Manage accounts shared by your organization."
						: "Manage accounts connected just for you."
			}
			tabs={<ConnectionsTabs value={activeTab} tabs={connectionTabs} />}
			actions={
				<>
					{scope === "organization" && canManageConnections && (
						<Button variant="outline" onClick={() => setAddMcpOpen(true)}>
							Add MCP server
						</Button>
					)}
					{scope === "organization" && canManageConnections && (
						<ManageCustomServers />
					)}
				</>
			}
		>
			{inventory.some((row) => !canManageRow(row)) && (
				<Alert>
					<Info aria-hidden />
					<AlertTitle>
						{inventory.some(canManageRow)
							? "Some accounts are view-only for you"
							: "You can view these accounts but not change them"}
					</AlertTitle>
					<AlertDescription>
						{local
							? "Check how these accounts are connected before changing them."
							: "Ask an organization admin to make the change, or to give you access."}
					</AlertDescription>
				</Alert>
			)}

			{serverSetup.failed && (
				<LoadError
					title="Could not check whether this server is already added"
					error={serverSetup.error}
					onRetry={serverSetup.retry}
					retrying={serverSetup.retrying}
				/>
			)}

			{actionError && (
				<Alert variant="destructive">
					<AlertTitle>The last action failed</AlertTitle>
					<AlertDescription>{actionError}</AlertDescription>
				</Alert>
			)}

			{accountEditor ? (
				<RenamePersonalAccountDialog
					key={accountEditor.id}
					initialLabel={accountEditor.initialLabel}
					isPending={accountMutation.isPending}
					onCancel={() => {
						if (!accountMutation.isPending) setAccountEditor(null);
					}}
					onSave={(label) =>
						accountMutation.mutate({ id: accountEditor.id, label })
					}
				/>
			) : null}
			{providersQuery.data?.hasMore && (
				<Alert>
					<AlertDescription>
						Search and filters cover the first {inventory.length} of{" "}
						{providersQuery.data.total} accounts.
					</AlertDescription>
				</Alert>
			)}
			{checkTarget && checkStatus && (
				<Alert
					aria-label="Account status"
					action={
						<Button
							disabled={providersQuery.isFetching}
							onClick={() => void providersQuery.refetch()}
						>
							Refresh account list
						</Button>
					}
				>
					<AlertTitle>
						{friendlyProviderName(checkTarget.provider)} ·{" "}
						{accountDisplayLabel(checkTarget)}
					</AlertTitle>
					<AlertDescription>
						{checkStatus.kind === "unchecked"
							? checkStatus.reason
							: checkStatus.label}
					</AlertDescription>
				</Alert>
			)}
			{!showAccess && !search.check && (
				<ConnectionsStatusSummary
					rows={inventory}
					checking={firstCheck}
					canManage={canManageRow}
					onFix={(row, action) => {
						if (!canManageRow(row)) return;
						setReviewedProvider(row.provider);
						setPendingConnect(
							action === "reconnect" ? { ...row, reconnect: true } : row,
						);
					}}
				/>
			)}
			{showAccess ? (
				<ConnectionAccountAccess />
			) : (
				<ListState
					query={firstCheck ? uncheckedQuery : providersQuery}
					label="accounts"
					rows={4}
					isEmpty={inventory.length === 0}
					empty={
						search.check ? (
							<ListNoMatches
								title="This account could not be found"
								description="Clear the account filter to see the other accounts available to you."
								onClear={() =>
									onSearchChange({
										check: undefined,
										connectionInstanceId: undefined,
										connect: undefined,
									})
								}
							/>
						) : (
							<ListEmpty
								icon={<Plugs aria-hidden="true" />}
								title="No accounts yet"
								description={
									scope === "organization"
										? local
											? "When an app on this Mac needs an account, it appears here to connect. Browse integrations to add one."
											: "When an app in this organization needs an account, it appears here to connect. Browse integrations to add one."
										: "When an app you use needs your own account, it appears here to connect. Browse integrations to add one."
								}
								action={
									<Button render={<OsRouterLink to="/explore/apps" />}>
										Browse integrations
									</Button>
								}
							/>
						)
					}
				>
					<ListLayout
						aria-label="Account list"
						toolbar={
							<>
								<SearchInput
									containerClassName="w-full max-sm:min-h-11 lg:w-72 lg:shrink-0"
									aria-label="Search accounts"
									placeholder="Search accounts"
									value={q}
									onChange={(e) => onSearchChange({ q: e.target.value })}
									trailing={
										<span className="hidden whitespace-nowrap text-kumo-subtle type-tedix-label sm:inline">
											{connectionInventoryCountLabel(
												totalFiltered,
												inventory.length,
												Boolean(providersQuery.data?.hasMore),
											)}
										</span>
									}
								/>
								<ConnectionStatusSelect
									value={statusFilter}
									onChange={(status) => onSearchChange({ status })}
								/>
							</>
						}
						isEmpty={totalFiltered === 0}
						empty={
							<ListNoMatches
								title="No accounts match these filters"
								description="Try another search or account status."
								onClear={() => onSearchChange({ q: "", status: "all" })}
							/>
						}
					>
						<AccountList
							owner={scope}
							groups={accountGroups}
							visibleGroups={groupAccounts(filteredAccounts)}
							checkedAt={providersQuery.data?.observedAt}
							isChecking={providersQuery.isFetching === true}
							onCheck={() => void providersQuery.refetch()}
							canManage={canManageRow}
							deniedReason={deniedReason}
							canAdd={canAddAccount}
							canBind={
								canBindPersonalAccounts &&
								(accountScope === "user" || canManageConnections)
							}
							isConnecting={connectingAppId !== null}
							isDisconnecting={disconnectMutation.isPending}
							isBinding={bindMutation.isPending}
							isAccountModePending={accountModeMutation.isPending}
							availableOpen={Boolean(q.trim()) || statusFilter !== "all"}
							onConnect={(row) => {
								if (!canManageRow(row)) return;
								setReviewedProvider(row.provider);
								setPendingConnect(row);
							}}
							onReconnect={(row) => {
								if (!canManageRow(row)) return;
								setReviewedProvider(row.provider);
								setPendingConnect({ ...row, reconnect: true });
							}}
							onAdd={handleAddPersonalAccount}
							onAccountModeChange={
								scope === "organization" && canManageConnections
									? (provider, accountMode) =>
											accountModeMutation.mutate({
												appId: provider.appId,
												accountMode,
											})
									: undefined
							}
							onRename={(row) => {
								if (!row.connectionInstanceId || !canManageRow(row)) return;
								setAccountEditor({
									providerId: row.provider.appId,
									id: row.connectionInstanceId,
									initialLabel: row.instanceLabel ?? "",
								});
							}}
							onDisconnect={(row) => {
								if (!canManageRow(row)) return;
								setDisconnectTarget({
									appId: row.provider.appId,
									providerName: row.connectionInstanceId
										? `${friendlyProviderName(row.provider)} · ${accountDisplayLabel(row)}`
										: friendlyProviderName(row.provider),
									tokenScope: row.scope,
									connectionInstanceId: row.connectionInstanceId,
								});
							}}
							onBind={(row, reference) => {
								if (!row.connectionInstanceId || !canBindPersonalAccounts)
									return;
								bindMutation.mutate({
									appId: reference.appId,
									providerId: row.provider.appId,
									connectionInstanceId: row.connectionInstanceId,
								});
							}}
							onSetAccessCheck={(row, checkEachPersonsAccess) => {
								if (!row.connectionInstanceId || !canManageRow(row)) return;
								accessCheckMutation.mutate({
									id: row.connectionInstanceId,
									checkEachPersonsAccess,
								});
							}}
							isSettingAccessCheck={accessCheckMutation.isPending}
							renderConsumerGrants={renderAccountGrants({
								scope,
								canManageConnections,
								canManagePersonalConnections,
							})}
							serviceHealth={serviceHealthByApp}
							onCheckService={handleCheckService}
						/>
					</ListLayout>
				</ListState>
			)}

			{scope === "organization" &&
			!showAccess &&
			operationalContext.data?.organization.id ? (
				<PageSection aria-label="Advanced checks">
					<Collapsible>
						<CollapsibleDefaultTrigger>
							{canAuditProviderSettings
								? "Advanced: find sign-in problems and check server traffic"
								: canManageConnections
									? "Advanced: check server traffic"
									: "Advanced: see server traffic settings"}
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent>
							<div className="mt-2 flex flex-col gap-6">
								{canAuditProviderSettings ? <ProviderAuditPanel /> : null}
								<NetworkBoundarySection
									organizationId={operationalContext.data.organization.id}
									canManage={canManageConnections}
								/>
							</div>
						</CollapsibleDefaultContent>
					</Collapsible>
				</PageSection>
			) : null}

			<PendingConnectDialog
				pendingConnect={pendingConnect}
				canConfirmConnect={canConfirmConnect}
				onCancel={() => setPendingConnect(null)}
				onContinue={(target) => {
					setPendingConnect(null);
					if (target.newEventSource) {
						const { appId } = target.provider;
						connectNamedAccount(target.provider, {
							label: friendlyProviderName(target.provider),
							scopes: target.requestedScopes,
							prepare: () =>
								osApi.providerEvents.prepareSource({ providerId: appId }),
						});
						return;
					}
					handleConnect(
						target.provider.appId,
						target.provider.connectionType,
						target.scope,
						target.connectionInstanceId,
						target.requestedScopes,
					);
				}}
			/>
			{apiKeyFlowAppId ? (
				<ApiKeyConnectDialog
					key={apiKeyFlowAppId}
					provider={apiKeyFlowProvider}
					isPending={storeApiKeyMutation.isPending}
					failure={
						storeApiKeyMutation.error
							? errorMessage(
									storeApiKeyMutation.error,
									"Could not save the API key. Try again.",
								)
							: undefined
					}
					onCancel={() => {
						if (!storeApiKeyMutation.isPending) setApiKeyFlowAppId(null);
					}}
					onSave={(payload) =>
						storeApiKeyMutation.mutate({
							providerId: apiKeyFlowAppId,
							...payload,
							tokenScope: apiKeyFlowScope,
						})
					}
				/>
			) : null}

			<AddMcpServerDialog
				key={serverSetup.setup?.url ?? "manual"}
				open={addMcpOpen || serverSetup.setup !== undefined}
				setup={serverSetup.setup}
				onAdded={(appId, connectionType) => {
					if (serverSetup.setup) {
						serverSetup.connect(appId);
						return;
					}
					setAddMcpOpen(false);
					if (connectionType === "api_key")
						handleConnect(appId, connectionType);
				}}
				onClose={() => {
					setAddMcpOpen(false);
					if (serverSetup.setup) serverSetup.dismiss();
				}}
			/>
			<DisconnectConnectionDialog
				target={disconnectTarget}
				isPending={disconnectMutation.isPending}
				error={disconnectMutation.error}
				onCancel={() => setDisconnectTarget(null)}
				onConfirm={(target) => {
					disconnectMutation.mutate({
						appId: target.appId,
						providerName: target.providerName,
						tokenScope: target.tokenScope,
						connectionInstanceId: target.connectionInstanceId,
					});
				}}
			/>
		</PageShell>
	);
}

import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	CapabilityNavigation,
	CapabilityViewNavigation,
} from "@/components/capability-navigation";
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
 * The connect/disconnect flows live in `@/lib/connections-actions` and are
 * shared with the Apps page panel, so the two surfaces cannot drift.
 */

import type {
	ConnectionProvider,
	ConnectionInventoryRow,
} from "@tedix/api-contract/schemas/connections";
import { useForm, useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Info, Plugs } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import * as z from "zod";
import { isImeComposing } from "@/lib/keyboard";
import { FormInput } from "@/components/forms/form-input";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SearchInput } from "@/components/kumo/search-input";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";

import { KumoTabs } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import {
	AccountList,
	accountLabel as accountDisplayLabel,
	accountStatus,
	friendlyProviderName,
	groupAccounts,
	type ServiceHealth,
} from "@/components/account-list";
import { ProviderAuditPanel } from "@/components/provider-audit-panel";
import { ConnectionResourceLimitsEditor } from "@/components/connection-resource-limits";
import { ConnectionAccountAccess } from "@/components/connection-account-access";
import { ConnectionConsumerGrantsEditor } from "@/components/connection-consumer-grants";
import {
	DisconnectConnectionDialog,
	type DisconnectConnectionTarget,
} from "@/components/connections-disconnect-dialog";
import { ListEmpty, ListState } from "@/components/list-state";
import type {
	AdminConnectionsSearch,
	ConnectionStatusFilter,
} from "@/lib/admin-connections-search";
import {
	effectiveConnectionScope,
	startOauthConnect,
	startNamedOauthConnect,
	useCanManageConnections,
	useCanBindPersonalAccounts,
	useCanManagePersonalOauthConnections,
	useDisconnectConnection,
} from "@/lib/connections-actions";
import { connectionAccountMode } from "@tedix/api-contract/utils/connection-account-mode";
import { osApi, osDirectReadApi } from "@/lib/api";
import { connectionsOverviewQueryOptions } from "@/lib/query-options/connections";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { NetworkBoundarySection } from "@/components/network-boundary-section";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import { buildConnectionsWebMcpTools } from "@/components/connections-webmcp-tools";
import { ConnectionToolSummary } from "@/components/connection-tool-summary";
import { AddMcpServerDialog } from "@/components/connections-add-mcp-dialog";
import { CustomProvidersDialog } from "@/components/connections-custom-providers-dialog";

function connectionInventoryCountLabel(
	shown: number,
	loaded: number,
	hasMore: boolean,
) {
	return `${shown} of ${hasMore ? `first ${loaded}` : loaded} shown`;
}

/** Search and status tabs over exact account rows, in either owner scope. */
function filterAccountRows(
	rows: ConnectionInventoryRow[],
	q: string,
	status: ConnectionStatusFilter,
) {
	const query = q.trim().toLowerCase();
	return rows.filter((row) => {
		if (
			query &&
			!`${row.provider.name} ${friendlyProviderName(row.provider)} ${row.instanceLabel ?? ""}`
				.toLowerCase()
				.includes(query)
		)
			return false;
		const kind = accountStatus(row).kind;
		if (status === "attention") return kind === "attention";
		if (status === "connected") return kind === "connected";
		if (status === "not_connected") return kind === "available";
		if (status === "used") return row.references.length > 0;
		if (status === "unused")
			return row.referencesComplete && row.references.length === 0;
		return true;
	});
}

export function AdminConnectionsPage({
	search,
	onSearchChange,
	scope = "organization",
}: {
	scope?: "organization" | "personal";
	search: AdminConnectionsSearch;
	onSearchChange: (next: Partial<AdminConnectionsSearch>) => void;
}) {
	const canManageConnections = useCanManageConnections();
	const canBindPersonalAccounts = useCanBindPersonalAccounts();
	const canManagePersonalOauthConnections =
		useCanManagePersonalOauthConnections();
	const queryClient = useQueryClient();
	const operationalContext = useOsOperationalContext();
	const { q, status: statusFilter, connect: autoConnectAppId } = search;

	const providersQuery = useQuery(
		connectionsOverviewQueryOptions({
			scope,
			q: "",
			status: "all",
			limit: 100,
			offset: 0,
			...(autoConnectAppId ? { providerId: autoConnectAppId } : {}),
		}),
	);
	const inventory = providersQuery.data?.rows ?? [];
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
	/** OS mounts no global toaster; action failures render as an inline alert. */
	const [reviewedProvider, setReviewedProvider] =
		useState<ConnectionProvider | null>(null);
	const [pendingConnect, setPendingConnect] = useState<
		| (ConnectionInventoryRow & {
				requestedScopes?: string[];
				/** Replaces a working credential, so the dialog states the consequence. */
				reconnect?: boolean;
		  })
		| null
	>(null);
	const canConfirmConnect =
		pendingConnect?.scope === "user" &&
		pendingConnect.provider.connectionType === "oauth"
			? canManagePersonalOauthConnections
			: canManageConnections;
	const [actionError, setActionError] = useState<string | null>(null);
	const [addMcpOpen, setAddMcpOpen] = useState(false);
	const [manageCustomOpen, setManageCustomOpen] = useState(false);
	const [accountEditor, setAccountEditor] = useState<{
		providerId: string;
		id: string;
		initialLabel: string;
	} | null>(null);
	const accountMutation = useMutation({
		mutationFn: async (input: { id: string; label: string }) => {
			await osApi.connections.renameConnectionInstance({
				id: input.id,
				label: input.label.trim(),
				scope: scope === "organization" ? "tenant" : "user",
			});
		},
		onSuccess: () => {
			setAccountEditor(null);
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not save personal account")),
	});
	const bindMutation = useMutation({
		mutationFn: (input: {
			appId: string;
			providerId: string;
			connectionInstanceId: string;
		}) =>
			osApi.connections.bindConnectionInstance({
				...input,
				scope: scope === "organization" ? "tenant" : "user",
			}),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not bind personal account")),
	});
	const accessCheckMutation = useMutation({
		mutationFn: (input: {
			id: string;
			checkEachPersonsAccess: boolean | null;
		}) => osApi.connections.setConnectionAccessCheck(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not change the access check")),
	});
	const accountModeMutation = useMutation({
		mutationFn: (input: {
			appId: string;
			accountMode: "single" | "multiple";
		}) => osApi.connections.setProviderAccountMode(input),
		onSuccess: () => {
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) =>
			setActionError(errorMessage(error, "Could not change account policy")),
	});
	const [serviceHealthByApp, setServiceHealthByApp] = useState<
		Record<string, ServiceHealth | undefined>
	>({});

	// ---------------------------------------------------------------------------
	// One list for both owners: filter exact rows, then group by provider.
	// ---------------------------------------------------------------------------
	const accountScope = scope === "organization" ? "tenant" : "user";
	const canManageAccounts =
		accountScope === "tenant"
			? canManageConnections
			: canManagePersonalOauthConnections;
	const canManageRow = (row: ConnectionInventoryRow) =>
		row.scope === "user" && row.provider.connectionType === "oauth"
			? canManagePersonalOauthConnections
			: canManageConnections;
	const deniedReason = (row: ConnectionInventoryRow) =>
		row.scope === "user" && row.provider.connectionType === "oauth"
			? "Managing your own account requires workspace access."
			: "Only an organization admin can change shared accounts and API keys.";
	const filteredAccounts = filterAccountRows(inventory, q, statusFilter);
	const accountGroups = groupAccounts(inventory);
	const totalFiltered = filteredAccounts.length;

	// ---------------------------------------------------------------------------
	// Review a setup deep link before opening consent or replacing a credential.
	// ---------------------------------------------------------------------------
	const autoConnectTriggered = useRef<string | null>(null);
	useEffect(() => {
		if (!autoConnectAppId) return;
		const key = `${autoConnectAppId}:${search.connectionInstanceId ?? ""}:${search.capability ?? ""}:${search.scopes ?? ""}`;
		if (autoConnectTriggered.current === key) return;
		const target = inventory.find(
			(row) =>
				row.provider.appId === autoConnectAppId &&
				row.connectionInstanceId === search.connectionInstanceId,
		);
		if (!target) return;
		const capability = target.capabilities?.find(
			(item) => item.id === search.capability,
		);
		if (
			search.capability &&
			(!capability ||
				capability.state === "connected" ||
				capability.state === "not_supported")
		)
			return;
		const requiredScopes =
			capability?.requiredScopes ??
			search.scopes
				?.split(",")
				.map((item) => item.trim())
				.filter(Boolean) ??
			[];
		if (
			!search.capability &&
			target.connection?.status === "connected" &&
			requiredScopes.every((item) => target.connection?.scopes.includes(item))
		)
			return;
		autoConnectTriggered.current = key;
		if (
			requiredScopes.length > 100 ||
			requiredScopes.some((item) => item.length > 500)
		) {
			setActionError(
				"The setup link contains too many or invalid permissions. Open the connection and reconnect from its capability list.",
			);
			return;
		}
		setReviewedProvider(target.provider);
		setPendingConnect({
			...target,
			reconnect: target.accountState === "expired",
			requestedScopes: requiredScopes.length
				? [
						...new Set([
							...(target.connection?.scopes ?? []),
							...requiredScopes,
						]),
					]
				: undefined,
		});
	}, [
		autoConnectAppId,
		inventory,
		search.connectionInstanceId,
		search.capability,
		search.scopes,
	]);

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
					"Failed to disconnect credential",
				),
			);
		}
	}, [disconnectMutation.isError, disconnectMutation.error]);

	const storeApiKeyMutation = useMutation({
		mutationFn: (input: {
			providerId: string;
			apiKey?: string;
			credentialFields?: Record<string, string>;
			tokenScope: "tenant" | "user";
		}) => osApi.connections.storeApiKey(input),
		onSuccess: () => {
			setApiKeyFlowAppId(null);
			setActionError(null);
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.connections(),
			});
		},
		onError: (error) => {
			setActionError(errorMessage(error, "Failed to save credential"));
		},
	});

	// ---------------------------------------------------------------------------
	// Connect handler
	// ---------------------------------------------------------------------------
	const canAddAccount = (provider: ConnectionProvider) =>
		canManageAccounts &&
		provider.referencedByOrg &&
		connectionAccountMode(provider).mode === "multiple";
	const handleAddPersonalAccount = (provider: ConnectionProvider) => {
		if (!canAddAccount(provider) || connectingAppId) return;
		setConnectingAppId(provider.appId);
		setActionError(null);
		void startNamedOauthConnect({
			appId: provider.appId,
			effectiveScope: accountScope,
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
		const isPersonalOauth = connectionType === "oauth" && tokenScope === "user";
		if (
			isPersonalOauth
				? !canManagePersonalOauthConnections
				: !canManageConnections
		)
			return;
		if (connectionType === "api_key") {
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

	const handleCheckService = async (appSlugs: string[]) => {
		setServiceHealthByApp((current) => ({
			...current,
			...Object.fromEntries(
				appSlugs.map((appSlug) => [
					appSlug,
					{
						status: "checking",
						detail: "",
						appSlug,
						toolCount: null,
					} satisfies ServiceHealth,
				]),
			),
		}));
		await Promise.all(
			appSlugs.map(async (appSlug) => {
				let health: ServiceHealth;
				try {
					const result = await osDirectReadApi.mcpHealth.run({
						appSlug,
						authStrategy: "auto",
						tasksExtension: "ignore",
					});
					health = {
						status: result.allPassed ? "healthy" : "unhealthy",
						detail: result.allPassed
							? `${result.passCount} protocol checks passed.`
							: `${result.failCount} of ${result.passCount + result.failCount} protocol checks failed.`,
						appSlug,
						toolCount: result.toolCount,
					};
				} catch (error) {
					health = {
						status: "error",
						detail: errorMessage(error, "The app service check could not run."),
						appSlug,
						toolCount: null,
					};
				}
				setServiceHealthByApp((current) => ({
					...current,
					[appSlug]: { ...health, checkedAt: new Date().toISOString() },
				}));
			}),
		);
	};

	const apiKeyFlowProvider = apiKeyFlowAppId
		? (providers.find((p) => p.appId === apiKeyFlowAppId) ??
			(reviewedProvider?.appId === apiKeyFlowAppId ? reviewedProvider : null))
		: null;

	const webMcpContext = useRef({
		openReview: (
			_action: "connect" | "disconnect",
			_row: ConnectionInventoryRow,
		): boolean => false,
	});
	webMcpContext.current = {
		openReview: (action, row) => {
			if (
				pendingConnect ||
				disconnectTarget ||
				apiKeyFlowAppId ||
				connectingAppId ||
				disconnectMutation.isPending
			)
				return false;
			const permitted =
				row.scope === "user" && row.provider.connectionType === "oauth"
					? canManagePersonalOauthConnections
					: canManageConnections;
			if (!permitted) return false;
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
		},
	};
	useWebMcpTools(
		"connections",
		() =>
			buildConnectionsWebMcpTools({
				scope,
				prepare: (action, row) => webMcpContext.current.openReview(action, row),
			}),
		[scope],
	);

	// ---------------------------------------------------------------------------
	// Render
	// ---------------------------------------------------------------------------
	return (
		<PageShell
			width="lg"
			above={<CapabilityNavigation active={scope} />}
			divided
			title="Accounts"
			announceDescription
			description={
				scope === "organization"
					? "Manage accounts shared by your organization."
					: "Manage accounts connected just for you."
			}
			actions={
				<>
					{scope === "organization" && canManageConnections && (
						<Button variant="outline" onClick={() => setAddMcpOpen(true)}>
							Add MCP server
						</Button>
					)}
					{scope === "organization" &&
						canManageConnections &&
						providers.some((provider) => provider.ownedByOrg) && (
							<Button
								variant="outline"
								onClick={() => setManageCustomOpen(true)}
							>
								Manage custom servers
							</Button>
						)}
					<CapabilityViewNavigation active={scope} />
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
						Ask an organization admin to make the change, or to give you access.
					</AlertDescription>
				</Alert>
			)}

			{scope === "organization" && operationalContext.data?.organization.id ? (
				<NetworkBoundarySection
					organizationId={operationalContext.data.organization.id}
					canManage={canManageConnections}
				/>
			) : null}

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
			{scope === "organization" && canManageConnections ? (
				<ProviderAuditPanel />
			) : null}
			{scope === "organization" && canManageConnections ? (
				<KumoTabs
					className="min-w-0"
					value={search.view ?? "accounts"}
					onValueChange={(value) =>
						onSearchChange({ view: value as AdminConnectionsSearch["view"] })
					}
					aria-label="Connections view"
					size="sm"
					tabs={[
						{
							value: "accounts",
							label: "Accounts",
							className: "type-tedix-control",
						},
						{
							value: "access",
							label: "Account access",
							className: "type-tedix-control",
						},
					]}
				/>
			) : null}
			{search.view === "access" &&
			scope === "organization" &&
			canManageConnections ? (
				<ConnectionAccountAccess />
			) : (
				<ListState
					query={providersQuery}
					label="accounts"
					rows={4}
					isEmpty={inventory.length === 0}
					empty={
						<ListEmpty
							icon={<Plugs aria-hidden="true" />}
							title="No accounts yet"
							description={
								scope === "organization"
									? "When an app in this organization needs an account, it appears here to connect. Browse apps to add one."
									: "When an app you use needs your own account, it appears here to connect. Browse apps to add one."
							}
							action={
								<Button render={<OsRouterLink to="/explore/apps" />}>
									Browse apps to add
								</Button>
							}
						/>
					}
				>
					<ListLayout
						aria-label="Account list"
						filters={
							<KumoTabs
								className="min-w-0"
								value={statusFilter}
								onValueChange={(value) =>
									onSearchChange({
										status: value as ConnectionStatusFilter,
									})
								}
								aria-label="Account status"
								size="sm"
								tabs={[
									{
										value: "all",
										label: "All",
										className: "type-tedix-control",
									},
									{
										value: "attention",
										label: "Needs attention",
										className: "type-tedix-control",
									},
									{
										value: "used",
										label: "In use",
										className: "type-tedix-control",
									},
									{
										value: "unused",
										label: "Unused",
										className: "type-tedix-control",
									},
								]}
							/>
						}
						toolbar={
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
						}
						isEmpty={totalFiltered === 0}
						empty={
							<ListEmpty
								title="No accounts match your filters"
								description="Try another search, or clear the filters to see every account."
								action={
									<Button
										variant="outline"
										onClick={() => onSearchChange({ q: "", status: "all" })}
									>
										Clear filters
									</Button>
								}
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
							renderConsumerGrants={
								scope === "organization"
									? (row) => (
											<div className="grid gap-4">
												<ConnectionConsumerGrantsEditor
													providerId={row.provider.appId}
													connectionInstanceId={row.connectionInstanceId}
													accountLabel={accountDisplayLabel(row)}
													canManage={canManageConnections}
												/>
												<ConnectionResourceLimitsEditor
													row={row}
													canManage={canManageConnections}
												/>
											</div>
										)
									: (row) =>
											row.scope === "user" ? (
												<ConnectionConsumerGrantsEditor
													scope="user"
													providerId={row.provider.appId}
													connectionInstanceId={row.connectionInstanceId}
													accountLabel={accountDisplayLabel(row)}
													canManage={canManagePersonalOauthConnections}
												/>
											) : null
							}
							serviceHealth={serviceHealthByApp}
							onCheckService={handleCheckService}
						/>
					</ListLayout>
				</ListState>
			)}

			<Dialog
				open={pendingConnect !== null}
				onOpenChange={(open) => {
					if (!open) setPendingConnect(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{pendingConnect?.reconnect ? "Reconnect" : "Connect"}{" "}
							{pendingConnect
								? friendlyProviderName(pendingConnect.provider)
								: null}
							{pendingConnect?.reconnect ? "?" : null}
						</DialogTitle>
						<DialogDescription>
							{pendingConnect?.scope === "tenant"
								? "Apps in this organization will use this account."
								: "Only you will be able to use this account."}{" "}
							{pendingConnect?.reconnect
								? pendingConnect.provider.connectionType === "api_key"
									? "You will enter a new key. It replaces the current key right away, and every app that uses it switches to the new key."
									: pendingConnect.connectionInstanceId
										? `Sign in with the original account for ${accountDisplayLabel(pendingConnect)}. This replaces the current sign-in.`
										: "You will sign in again. The new sign-in replaces the current one right away. If you sign in as a different account, apps use that account from then on."
								: null}{" "}
							{pendingConnect?.provider.connectionType === "api_key"
								? "Nothing changes until you save the key."
								: "Nothing changes until you finish with the provider."}
						</DialogDescription>
					</DialogHeader>
					{pendingConnect && (
						<ConnectionToolSummary
							providerName={friendlyProviderName(pendingConnect.provider)}
							capabilities={pendingConnect.toolCapabilities}
							safetyNote
						/>
					)}
					{pendingConnect?.requestedScopes?.length ? (
						<Collapsible>
							<CollapsibleDefaultTrigger className="w-fit">
								Details
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<Text role="label" tone="secondary" className="pt-2">
									OAuth scopes: {pendingConnect.requestedScopes.join(", ")}
								</Text>
							</CollapsibleDefaultContent>
						</Collapsible>
					) : null}
					{!canConfirmConnect && (
						<Alert>
							<AlertTitle>Setup requires permission</AlertTitle>
							<AlertDescription>
								Ask an organization admin to manage this connection or grant you
								access. Your connection has not changed.
							</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button variant="outline" onClick={() => setPendingConnect(null)}>
							Cancel
						</Button>
						<Button
							disabled={!canConfirmConnect}
							onClick={() => {
								const target = pendingConnect;
								if (!target) return;
								setPendingConnect(null);
								handleConnect(
									target.provider.appId,
									target.provider.connectionType,
									target.scope,
									target.connectionInstanceId,
									target.requestedScopes,
								);
							}}
						>
							Continue
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			{apiKeyFlowAppId ? (
				<ApiKeyConnectDialog
					key={apiKeyFlowAppId}
					provider={apiKeyFlowProvider}
					isPending={storeApiKeyMutation.isPending}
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
				open={addMcpOpen}
				onClose={() => setAddMcpOpen(false)}
			/>
			<CustomProvidersDialog
				open={manageCustomOpen}
				providers={providers}
				onClose={() => setManageCustomOpen(false)}
			/>
			<DisconnectConnectionDialog
				target={disconnectTarget}
				isPending={disconnectMutation.isPending}
				error={disconnectMutation.error}
				onCancel={() => setDisconnectTarget(null)}
				onConfirm={(target) => {
					disconnectMutation.mutate({
						appId: target.appId,
						tokenScope: target.tokenScope,
						connectionInstanceId: target.connectionInstanceId,
					});
				}}
			/>
		</PageShell>
	);
}

const RenameAccountSchema = z.object({
	label: z.string().trim().min(1, "Enter an account label").max(100),
});

function RenamePersonalAccountDialog({
	initialLabel,
	isPending,
	onCancel,
	onSave,
}: {
	initialLabel: string;
	isPending: boolean;
	onCancel: () => void;
	onSave: (label: string) => void;
}) {
	const form = useZodForm({
		schema: RenameAccountSchema,
		defaultValues: { label: initialLabel },
		validateOn: "submit",
		onSubmit: ({ value }) => {
			if (!isPending) onSave(value.label);
		},
	});
	const label = useStore(form.store, (state) => state.values.label);

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onCancel();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Rename personal account</DialogTitle>
					<DialogDescription>
						Use a label such as Work or Personal. Renaming does not change the
						signed-in account or share it with your organization.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					<FormField form={form} name="label" label="Account label">
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								maxLength={100}
								autoFocus
								onKeyDown={(event) => {
									if (event.key === "Enter" && isImeComposing(event)) {
										event.preventDefault();
									}
								}}
							/>
						)}
					</FormField>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={onCancel}
							disabled={isPending}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={!label.trim() || isPending}>
							Save account
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

function ApiKeyConnectDialog({
	provider,
	isPending,
	onCancel,
	onSave,
}: {
	provider: ConnectionProvider | null;
	isPending: boolean;
	onCancel: () => void;
	onSave: (
		payload: { apiKey: string } | { credentialFields: Record<string, string> },
	) => void;
}) {
	const inputFields = provider?.credentialProfile?.inputFields ?? [];
	const hasStructuredFields = inputFields.length > 0;
	const form = useForm({
		defaultValues: {
			apiKey: "",
			values: inputFields.map((field) => field.defaultValue ?? ""),
		},
		onSubmit: ({ value }) => {
			if (isPending) return;
			if (hasStructuredFields) {
				const ready = inputFields.every(
					(field, index) =>
						field.required === false || Boolean(value.values[index]?.trim()),
				);
				if (!ready) return;
				onSave({
					credentialFields: Object.fromEntries(
						inputFields.map((field, index) => [
							field.name,
							value.values[index] ?? "",
						]),
					),
				});
				return;
			}
			const trimmed = value.apiKey.trim();
			if (!trimmed) return;
			onSave({ apiKey: trimmed });
		},
	});
	const values = useStore(form.store, (state) => state.values);
	const hasCredential = hasStructuredFields
		? inputFields.every(
				(field, index) =>
					field.required === false || Boolean(values.values[index]?.trim()),
			)
		: Boolean(values.apiKey.trim());

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onCancel();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{`Connect ${provider?.name ?? "Service"}`}</DialogTitle>
					<DialogDescription>
						The key is encrypted and stored for the selected credential scope.
					</DialogDescription>
				</DialogHeader>

				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					<div className="space-y-4">
						{hasStructuredFields ? (
							inputFields.map((inputField, index) => (
								<FormField
									key={inputField.name}
									form={form}
									name={`values[${index}]`}
									label={inputField.label}
									description={inputField.helpText}
									optional={inputField.required === false}
								>
									{(field, meta) =>
										inputField.type === "text" ? (
											<FormInput
												field={field}
												{...meta}
												type="text"
												placeholder={inputField.placeholder}
												onKeyDown={(event) => {
													if (event.key === "Enter" && isImeComposing(event)) {
														event.preventDefault();
													}
												}}
												autoComplete="off"
												autoFocus={index === 0}
											/>
										) : (
											<SensitiveInput
												id={meta.id}
												aria-labelledby={`${meta.id}-label`}
												aria-invalid={meta.invalid || undefined}
												aria-describedby={meta.descriptionId}
												aria-errormessage={meta.errorId}
												placeholder={inputField.placeholder}
												value={(field.state.value ?? "") as string}
												onValueChange={field.handleChange}
												onKeyDown={(event) => {
													if (event.key === "Enter" && !isImeComposing(event)) {
														event.preventDefault();
														void form.handleSubmit();
													}
												}}
												autoComplete="off"
												autoFocus={index === 0}
											/>
										)
									}
								</FormField>
							))
						) : (
							<FormField
								form={form}
								name="apiKey"
								label="API key"
								description={
									provider?.credentialProfile?.helpText ??
									"To use multiple project keys, create a separate connection for each project."
								}
							>
								{(field, meta) => (
									<SensitiveInput
										id={meta.id}
										aria-labelledby={`${meta.id}-label`}
										aria-invalid={meta.invalid || undefined}
										aria-describedby={meta.descriptionId}
										aria-errormessage={meta.errorId}
										placeholder="Enter your API key..."
										value={(field.state.value ?? "") as string}
										onValueChange={field.handleChange}
										onKeyDown={(event) => {
											if (event.key === "Enter" && !isImeComposing(event)) {
												event.preventDefault();
												void form.handleSubmit();
											}
										}}
										autoComplete="off"
										autoFocus
									/>
								)}
							</FormField>
						)}
						{hasStructuredFields ? (
							<Text role="body" tone="secondary">
								{provider?.credentialProfile?.helpText ??
									"To use multiple project keys, create a separate connection for each project."}
							</Text>
						) : null}
					</div>
					<DialogFooter>
						<Button
							type="submit"
							className="w-full sm:w-auto"
							loading={isPending}
							disabled={isPending || !hasCredential}
						>
							Save key
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

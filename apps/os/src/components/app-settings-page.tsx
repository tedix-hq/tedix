/**
 * /apps/$appId/settings — app configuration in two tabs. General holds the
 * details form (with logo upload), MCP config display, MCP OAuth settings,
 * tedi assignments, secrets, and the name-confirmed danger zone. Config
 * versions lists versions with their state and creates, publishes and
 * activates them.
 *
 * The app record reads through the ONE generated entry
 * (`apps.getByIdWithTools`); every `apps.update` invalidates the apps domain
 * so the layout header and sibling tabs converge.
 *
 * Write affordances mirror the server gates: `apps:update` for the form and
 * MCP settings, `secrets:manage` for secret deletion. The delete additionally
 * requires an exact app-name confirmation in the danger zone.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import type { App } from "@tedix/api-contract/schemas/app";
import { Key, Trash } from "@phosphor-icons/react";
import { lazy, Suspense, useContext, useState, type ReactNode } from "react";
import { LoadingArea } from "@/components/loading-area";
import { toast } from "@/components/kumo/toast";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { AppGatewayMembership } from "@/components/app-gateway-membership";
import { AppConfigVersions } from "@/components/app-config-versions";
import { AppEffectiveConfig } from "@/components/app-effective-config";
import { AppImageUpload } from "@/components/app-image-upload";
import { SecretAdapterUsage } from "@/components/app-adapter-secret-usage";
import { mcpEndpointUrl } from "@/components/app-detail";
import { sentenceCase } from "@/lib/format";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/kumo/alert-dialog";
import { LoadError } from "@/components/kumo/alert";
import {
	AppTabTable,
	AppTabHeader,
	AppTabLoading,
	AppTabEmpty,
	AppTabError,
	AppTabDate,
} from "./app-detail-tab-shared";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Grid } from "@/components/kumo/grid";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SettingsSection } from "@/components/kumo/page";
import { SelectItem } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { SettingsSectionLayout } from "@/components/settings-section-navigation";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { TypedConfirmDialog } from "@/components/typed-confirm-dialog";
import { osApi } from "@/lib/api";
import {
	APPS_MANAGE_DENIED_REASON,
	SECRETS_MANAGE_DENIED_REASON,
	useCanManageApps,
	useCanManageSecrets,
} from "@/lib/app-permissions";
import {
	appDetailQueryOptions,
	appSecretsListQueryOptions,
	mcpServerStatusQueryOptions,
} from "@/lib/query-options/apps";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";
import { OsIdentityContext } from "@/lib/os-identity-context";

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

/**
 * An agent opens Settings only for the organization's test app. It sees the
 * secrets read-only and can change config versions; the gateway checks each
 * change under the agent's own credential and approval rules.
 */
function AgentAppSettings({ appId }: { appId: string }) {
	const detail = useQuery({
		...appDetailQueryOptions(appId),
		enabled: appId.length > 0,
	});
	const app = detail.data?.app ?? null;
	return (
		<Grid gap="none" className="gap-tedix-section">
			<AppTabHeader title="Settings" />
			<Tabs defaultValue="general">
				<TabsList aria-label="App settings tabs" variant="line">
					<TabsTrigger value="general">General</TabsTrigger>
					<TabsTrigger value="config-versions">Config versions</TabsTrigger>
				</TabsList>
				<TabsContent value="general" className="pt-4">
					<SecretsSection appId={appId} readOnly />
				</TabsContent>
				<TabsContent value="config-versions" className="pt-4">
					{app ? (
						<AppConfigVersions key={appId} app={app} canManage />
					) : detail.isError ? (
						<AppTabError title="App settings are unavailable" query={detail}>
							{errorMessage(detail.error, "The app could not be read.")}
						</AppTabError>
					) : (
						<AppTabLoading label="Loading config versions" />
					)}
				</TabsContent>
			</Tabs>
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

	return (
		<Grid gap="none" className="gap-tedix-section">
			<AppTabHeader
				title="Settings"
				description="Manage this app, access and secrets."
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
			<Tabs defaultValue="general">
				<TabsList aria-label="App settings tabs" variant="line">
					<TabsTrigger value="general">General</TabsTrigger>
					<TabsTrigger value="config-versions">Config versions</TabsTrigger>
					<TabsTrigger value="effective-config">
						Effective configuration
					</TabsTrigger>
				</TabsList>
				<TabsContent key={appId} value="general" className="pt-4" keepMounted>
					<SettingsSectionLayout
						ariaLabel="App settings sections"
						items={APP_SETTINGS_SECTION_ITEMS}
					>
						<div id="app-settings-gateway" className="scroll-mt-24">
							<AppGatewayMembership appId={appId} canManage={canManage} />
						</div>
						<div id="app-settings-details" className="scroll-mt-24">
							<AppDetailsForm app={app} canManage={canManage} />
						</div>
						<div id="app-settings-mcp" className="scroll-mt-24 space-y-6">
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
						<div id="app-settings-tedis" className="scroll-mt-24 space-y-6">
							<Suspense fallback={<LoadingArea className="h-24" />}>
								<AppTediAssignments appId={appId} />
							</Suspense>
							{isGatewayApp(app) ? (
								<Suspense fallback={<LoadingArea className="h-24" />}>
									<AppAggregatedTedis app={app} canManage={canManage} />
								</Suspense>
							) : null}
						</div>
						<div id="app-settings-secrets" className="scroll-mt-24">
							<SecretsSection appId={appId} />
						</div>
						<div id="app-settings-danger" className="scroll-mt-24">
							<DangerZone
								appId={appId}
								appName={app.name}
								canManage={canManage}
							/>
						</div>
					</SettingsSectionLayout>
				</TabsContent>
				<TabsContent value="config-versions" className="pt-4">
					<AppConfigVersions key={appId} app={app} canManage={canManage} />
				</TabsContent>
				<TabsContent value="effective-config" className="pt-4">
					<AppEffectiveConfig key={appId} appId={appId} />
				</TabsContent>
			</Tabs>
		</Grid>
	);
}

// =============================================================================
// APP DETAILS FORM
// =============================================================================

const UpdateAppSchema = z.object({
	name: z.string().min(1, "Name is required").max(100),
	slug: z
		.string()
		.min(1)
		.max(100)
		.regex(
			/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/,
			"Lowercase alphanumeric with hyphens",
		),
	description: z.string().max(500).optional().or(z.literal("")),
	primaryDomain: z.string().optional().or(z.literal("")),
	visibility: z.enum(["public", "private", "disabled"]),
});

function AppDetailsForm({ app, canManage }: { app: App; canManage: boolean }) {
	const queryClient = useQueryClient();

	const updateMutation = useMutation({
		mutationFn: (values: z.infer<typeof UpdateAppSchema>) =>
			osApi.apps.update({
				appId: app.id,
				name: values.name,
				slug: values.slug,
				description: values.description || null,
				primaryDomain: values.primaryDomain || null,
				visibility: values.visibility,
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
			toast.success("App updated");
		},
		onError: (error) => {
			toast.error(errorMessage(error, "The app settings could not be saved."));
		},
	});

	const form = useZodForm({
		schema: UpdateAppSchema,
		defaultValues: {
			name: app.name,
			slug: app.slug,
			description: app.description ?? "",
			primaryDomain: app.primaryDomain ?? "",
			visibility: (app.visibility ?? "private") as
				| "public"
				| "private"
				| "disabled",
		},
		onSubmit: ({ value }) => {
			updateMutation.mutate(value);
		},
	});

	return (
		<SettingsSection heading="App details">
			{app.appStoreStatus && (
				<Text as="p" role="label" tone="secondary">
					Catalog status{" "}
					<Badge variant="outline">{sentenceCase(app.appStoreStatus)}</Badge>
				</Text>
			)}
			<SettingsForm
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					form.handleSubmit();
				}}
			>
				<div className="grid gap-4 sm:grid-cols-2">
					<FormField form={form} name="name" label="Name">
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="My App"
								disabled={!canManage}
							/>
						)}
					</FormField>

					<FormField form={form} name="slug" label="Slug">
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="my-app"
								disabled={!canManage}
							/>
						)}
					</FormField>
				</div>

				<FormField form={form} name="description" label="Description" optional>
					{(field, meta) => (
						<FormTextarea
							field={field}
							id={meta.id}
							descriptionId={meta.descriptionId}
							errorId={meta.errorId}
							placeholder="What this app does..."
							rows={2}
							disabled={!canManage}
						/>
					)}
				</FormField>

				<div className="grid gap-4 sm:grid-cols-2">
					<FormField
						form={form}
						name="primaryDomain"
						label="Primary domain"
						optional
					>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="https://example.com"
								disabled={!canManage}
							/>
						)}
					</FormField>

					<FormField form={form} name="visibility" label="Visibility">
						{(field, meta) => (
							<FormSelect
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="Select visibility"
								disabled={!canManage}
							>
								<SelectItem value="public">Public</SelectItem>
								<SelectItem value="private">Private</SelectItem>
								<SelectItem value="disabled">Disabled</SelectItem>
							</FormSelect>
						)}
					</FormField>
				</div>

				<div className="space-y-2">
					<Text as="p" role="body" weight="medium" className="m-0">
						Logo
					</Text>
					<AppImageUpload
						appId={app.id}
						currentImageUrl={app.logoUrl}
						fallbackText={app.name}
						disabled={!canManage}
					/>
				</div>

				<form.Subscribe
					selector={(s) => [s.canSubmit, s.isPristine, s.isSubmitting]}
				>
					{([canSubmit, isPristine, isSubmitting]) => (
						<Button
							type="submit"
							disabled={
								!canManage ||
								!canSubmit ||
								isPristine ||
								updateMutation.isPending
							}
							title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
						>
							{isSubmitting || updateMutation.isPending
								? "Saving..."
								: "Save changes"}
						</Button>
					)}
				</form.Subscribe>
			</SettingsForm>
		</SettingsSection>
	);
}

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

function McpConfigDisplay({ app }: { app: App }) {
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

function McpScopeSyncStatus({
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
function StaleReadNotice({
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

// =============================================================================
// SECRETS SECTION
// =============================================================================

function SecretsSection({
	appId,
	readOnly = false,
}: {
	appId: string;
	readOnly?: boolean;
}) {
	const hasManagePermission = useCanManageSecrets();
	const canManageSecrets = !readOnly && hasManagePermission;
	const secrets = useQuery({
		...appSecretsListQueryOptions(appId),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	const secretRows = secrets.data?.data ?? [];
	const secretsStale = secrets.isError && secrets.data != null;

	return (
		<SettingsSection heading="Secrets">
			{secrets.isPending && <AppTabLoading label="Loading secrets" />}
			{secrets.isError && !secrets.data && (
				<AppTabError title="Secrets are unavailable" query={secrets}>
					{errorMessage(secrets.error, "The secrets could not be read.")}
				</AppTabError>
			)}
			{secretsStale && (
				<StaleReadNotice
					title="Secrets could not be refreshed"
					error={secrets.error}
					query={secrets}
					before={
						secretRows.length
							? "Showing the secrets last loaded"
							: "No secrets were configured as of"
					}
					after={
						secretRows.length
							? "— they may be out of date."
							: "— that is not confirmed now."
					}
				/>
			)}
			{secrets.data && !secretsStale && secretRows.length === 0 && (
				<AppTabEmpty
					icon={<Key size={20} />}
					title="No secrets configured"
					description="No secrets configured for this app."
				/>
			)}

			{secretRows.length > 0 && (
				<AppTabTable
					label="App secrets"
					headings={
						<>
							<TableHead>Secret</TableHead>
							<TableHead>Added</TableHead>
							<TableHead className="text-right">
								<span className="sr-only">Actions</span>
							</TableHead>
						</>
					}
				>
					{secretRows.map((secret) => (
						<SecretRow
							key={secret.id}
							secret={secret}
							appId={appId}
							canManage={canManageSecrets}
						/>
					))}
				</AppTabTable>
			)}
		</SettingsSection>
	);
}

function SecretRow({
	secret,
	appId,
	canManage,
}: {
	secret: {
		id: string;
		name: string;
		hint: string | null;
		createdAt: string;
	};
	appId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const listKey = appSecretsListQueryOptions(appId).queryKey;

	const deleteMutation = useMutation({
		mutationFn: () => osApi.appSecrets.delete({ appId, secretId: secret.id }),
		onMutate: async () => {
			await queryClient.cancelQueries({ queryKey: osQueryKeys.appSecrets() });
			const previous = queryClient.getQueryData(listKey);
			queryClient.setQueryData(listKey, (old) =>
				old
					? { ...old, data: old.data.filter((row) => row.id !== secret.id) }
					: old,
			);
			return { previous };
		},
		onError: (_error, _vars, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error("Failed to delete secret");
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appSecrets() });
		},
		onSuccess: () => {
			toast.success("Secret deleted");
		},
	});

	return (
		<TableRow>
			<TableCell className="whitespace-normal break-all">
				<div className="min-w-0">
					<Text as="span" role="body" tone="mono">
						{secret.name}
					</Text>
					{secret.hint && (
						<Text as="span" role="label" tone="secondary" className="ml-2">
							({secret.hint})
						</Text>
					)}
					<SecretAdapterUsage appId={appId} secretId={secret.id} />
				</div>
			</TableCell>
			<TableCell>
				<AppTabDate value={secret.createdAt} />
			</TableCell>
			<TableCell className="text-right">
				<AlertDialog>
					<AlertDialogTrigger
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								className="self-end text-kumo-danger hover:text-kumo-danger sm:self-auto"
								disabled={!canManage || deleteMutation.isPending}
								title={canManage ? undefined : SECRETS_MANAGE_DENIED_REASON}
								aria-label={`Delete secret ${secret.name}`}
								icon={<Trash size={14} />}
							/>
						}
					/>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>Delete {secret.name}?</AlertDialogTitle>
							<AlertDialogDescription>
								Requests that depend on this secret may stop working. This
								action cannot be undone.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								variant="destructive"
								disabled={deleteMutation.isPending}
								onClick={() => deleteMutation.mutate()}
							>
								{deleteMutation.isPending ? "Deleting..." : "Delete secret"}
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</TableCell>
		</TableRow>
	);
}

// =============================================================================
// DANGER ZONE
// =============================================================================

function DangerZone({
	appId,
	appName,
	canManage,
}: {
	appId: string;
	appName: string;
	canManage: boolean;
}) {
	const [open, setOpen] = useState(false);
	const navigate = useNavigate();
	const queryClient = useQueryClient();

	const deleteMutation = useMutation({
		mutationFn: () => osApi.apps.delete({ appId }),
		onSuccess: () => {
			toast.success("App deleted");
			// The deleted app is gone from the list and detail entries alike.
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
			navigate({ to: "/apps" });
		},
	});

	return (
		<Card id="app-danger-zone" tabIndex={-1}>
			<CardHeader>
				<CardTitle className="text-kumo-danger">Delete app</CardTitle>
			</CardHeader>
			<CardContent>
				<Text as="p" role="body" tone="secondary" className="mb-4">
					Permanently delete this app and all associated data (tools, adapters,
					content, analytics).
				</Text>
				<Button
					variant="destructive"
					size="sm"
					disabled={!canManage}
					title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
					onClick={() => setOpen(true)}
				>
					Delete app
				</Button>
				<TypedConfirmDialog
					open={open}
					onOpenChange={(nextOpen) => {
						if (!nextOpen) deleteMutation.reset();
						setOpen(nextOpen);
					}}
					title={`Delete ${appName}?`}
					description="This action cannot be undone. Type the app name to confirm."
					expectedName={appName}
					nameLabel="App name"
					confirmLabel="Delete forever"
					pendingLabel="Deleting…"
					destructive
					isPending={deleteMutation.isPending}
					error={deleteMutation.error}
					onConfirm={() => deleteMutation.mutate()}
				/>
			</CardContent>
		</Card>
	);
}

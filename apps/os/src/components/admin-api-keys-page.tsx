/**
 * Admin › API keys
 *
 * API-key management, backed by the same `organizations` oRPC contract. Full CRUD: list,
 * create, revoke, rotate, delete; the raw key is shown once on create/rotate.
 *
 * The organization id comes from the credential-resolved operational context —
 * never from the hostname or a path segment. Section access is gated once by
 * the /admin layout (`admin-layout.tsx`); the API re-checks `api_keys:manage`
 * on every mutation, so this page carries no per-page role check.
 *
 * Rotation is step-up-gated server-side (`requireStepUp` on
 * `organizations.rotateApiKey`): the stepped-up session JWT travels as a
 * mutation ARGUMENT through `getAuthenticatedOsApi(token)` because the OS
 * same-origin `/api` proxy strips Authorization — see `@/lib/step-up-auth`.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowsClockwise, Key, Plus } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import {
	buildApiKeysWebMcpTools,
	type ApiKeyDraft,
} from "@/components/api-keys-webmcp-tools";
import {
	API_KEY_ENVIRONMENT_LABELS,
	type ApiKeyFilter,
	CREATE_API_KEY_STEP_UP_INTENT,
	type CreateKeyDraft,
	expiringKeysSummary,
	type KeyAction,
	keyActionDescription,
	keyActionLabel,
	keyActionTitle,
	parseCreateKeyDraft,
	parseRotateKeyIntent,
	ROTATE_API_KEY_STEP_UP_INTENT,
	type RotateKeyIntent,
} from "@/components/admin-api-keys-model";
import { CreateKeyDialog } from "@/components/admin-api-keys-create-dialog";
import { RawKeyDialog } from "@/components/admin-api-keys-raw-key-dialog";
import {
	ApiKeyMobileRow,
	apiKeyColumns,
} from "@/components/admin-api-keys-table";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { DataTable } from "@/components/kumo/data-table";
import { Loader } from "@/components/kumo/loader";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { Pagination } from "@/components/kumo/pagination";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { ListSkeleton } from "@/components/list-skeleton";
import { errorMessage } from "@/lib/orpc-error";
import { Surface } from "@/components/kumo/surface";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { getAuthenticatedOsApi, osApi } from "@/lib/api";
import {
	API_KEYS_PAGE_SIZE,
	apiKeyListQueryOptions,
	EXPIRING_API_KEYS_WINDOW_DAYS,
	expiringApiKeysQueryOptions,
} from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";
import { useStepUpAuth } from "@/lib/step-up-auth";
import { useStepUpResume } from "@/lib/step-up-resume";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

function ApiKeysPanelPending() {
	return (
		<PageSection aria-busy="true" aria-label="Loading API keys">
			<Surface tier="panel" className="space-y-3 p-4">
				<ListSkeleton rows={3} rowClassName="h-16" />
			</Surface>
		</PageSection>
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const STATUS_FILTER_ITEMS = [
	{ value: "", label: "All statuses" },
	{ value: "active", label: "Active" },
	{ value: "revoked", label: "Revoked" },
	{ value: "expired", label: "Expired" },
];
const ENVIRONMENT_FILTER_ITEMS = [
	{ value: "", label: "All environments" },
	{ value: "test", label: API_KEY_ENVIRONMENT_LABELS.test },
	{ value: "live", label: API_KEY_ENVIRONMENT_LABELS.live },
];

export function AdminApiKeysPage({
	page,
	status,
	environment,
	onPageChange,
	onFilterChange,
}: {
	/** 1-based page from the route's validated search — never component state. */
	page: number;
	/** Filters from the route's validated search; absent means every key. */
	status?: ApiKeyFilter["status"];
	environment?: ApiKeyFilter["environment"];
	onPageChange: (page: number) => void;
	/** Sets the changed filter and resets to page 1 (the route owns both). */
	onFilterChange: (filter: ApiKeyFilter) => void;
}) {
	const context = useOsOperationalContext();

	return (
		<PageShell
			title="API keys"
			description={
				<>
					API keys let scripts and services use Tedix on behalf of this
					organization. You choose what each key can do. To add a key from
					OpenAI, Anthropic or another AI provider, open{" "}
					<Link
						to="/account/settings/$section"
						params={{ section: "models" }}
						className="text-kumo-link underline"
					>
						Providers
					</Link>
					.
				</>
			}
		>
			{context.isPending ? (
				<ApiKeysPanelPending />
			) : context.isError || !context.data ? (
				<LoadError
					title="API keys are unavailable"
					error={context.error}
					onRetry={() => {
						void context.refetch();
					}}
					retrying={context.isFetching}
				/>
			) : (
				<AdminApiKeysBody
					onPageChange={onPageChange}
					descopeTenantId={
						context.data.organization.descopeTenantId ?? undefined
					}
					organizationId={context.data.organization.id}
					page={page}
					status={status}
					environment={environment}
					onFilterChange={onFilterChange}
				/>
			)}
		</PageShell>
	);
}

function AdminApiKeysBody({
	descopeTenantId,
	organizationId,
	page,
	status,
	environment,
	onPageChange,
	onFilterChange,
}: {
	descopeTenantId?: string;
	organizationId: string;
	page: number;
	status?: ApiKeyFilter["status"];
	environment?: ApiKeyFilter["environment"];
	onPageChange: (page: number) => void;
	onFilterChange: (filter: ApiKeyFilter) => void;
}) {
	const queryClient = useQueryClient();
	const offset = (page - 1) * API_KEYS_PAGE_SIZE;
	const filtered = status !== undefined || environment !== undefined;
	const createResume = useStepUpResume<CreateKeyDraft>({
		key: CREATE_API_KEY_STEP_UP_INTENT,
		parse: parseCreateKeyDraft,
	});
	const rotateResume = useStepUpResume<RotateKeyIntent>({
		key: ROTATE_API_KEY_STEP_UP_INTENT,
		parse: parseRotateKeyIntent,
	});
	const [showCreate, setShowCreate] = useState(createResume.intent !== null);
	const [initialDraft, setInitialDraft] = useState<ApiKeyDraft | null>(null);
	const [pendingAction, setPendingAction] = useState<KeyAction | null>(null);
	const [rawKeyDialog, setRawKeyDialog] = useState<{
		rawKey: string;
		name: string;
	} | null>(null);
	const [actionFailure, setActionFailure] = useState<string | null>(
		createResume.failure ?? rotateResume.failure,
	);

	const listQuery = useQuery({
		...apiKeyListQueryOptions({
			organizationId,
			limit: API_KEYS_PAGE_SIZE,
			offset,
			status,
			environment,
		}),
		staleTime: 30_000,
	});

	// `organizations.getExpiringKeys`: a quiet read — the banner renders only when a key
	// actually needs attention, and a failed read stays silent.
	const expiringQuery = useQuery(
		expiringApiKeysQueryOptions(organizationId, EXPIRING_API_KEYS_WINDOW_DAYS),
	);

	/** Every mutation can change both the list and the expiring set. */
	function invalidate() {
		return Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apiKeys() }),
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.expiringApiKeys(),
			}),
		]);
	}

	const revokeMutation = useMutation({
		mutationFn: (keyId: string) =>
			osApi.organizations.revokeApiKey({ organizationId, keyId }),
		onSuccess: async () => {
			await invalidate();
			setPendingAction(null);
		},
		onError: (error) =>
			setActionFailure(errorMessage(error, "Failed to revoke API key")),
	});

	const deleteMutation = useMutation({
		mutationFn: (keyId: string) =>
			osApi.organizations.deleteApiKey({ organizationId, keyId }),
		onSuccess: async () => {
			await invalidate();
			setPendingAction(null);
		},
		onError: (error) =>
			setActionFailure(errorMessage(error, "Failed to delete API key")),
	});

	// Step-up: the API rejects organizations.rotateApiKey unless the presented
	// token carries Descope's `su` claim. The token travels as a mutation
	// argument rather than component state — the step-up callback fires and the
	// mutation is dispatched in the same tick, so a `useState` token would still
	// be null when `mutationFn` read it.
	const { requireStepUp, StepUpDialog } = useStepUpAuth({
		tenantId: descopeTenantId,
		title: "Confirm your identity",
		localTitle: "Rotate this API key?",
		description: "Sign in again to create a replacement API key.",
		onFailure: (message) => setActionFailure(message),
		// A step-up flow that redirects loses this component. The key id rides
		// the round trip in sessionStorage so the rotation still happens.
		intentKey: ROTATE_API_KEY_STEP_UP_INTENT,
		autoResume: rotateResume.intent !== null,
		onResume: (steppedUpToken) => {
			const keyId = rotateResume.intent?.keyId;
			if (!keyId) return;
			rotateMutation.mutate({ keyId, steppedUpToken });
		},
	});

	const rotateMutation = useMutation({
		mutationFn: ({
			keyId,
			steppedUpToken,
		}: {
			keyId: string;
			steppedUpToken: string;
		}) =>
			getAuthenticatedOsApi(steppedUpToken).organizations.rotateApiKey({
				organizationId,
				keyId,
			}),
		onSuccess: (result) => {
			setPendingAction(null);
			setRawKeyDialog({ rawKey: result.rawKey, name: result.apiKey.name });
			void invalidate();
		},
		onError: (error) =>
			setActionFailure(errorMessage(error, "Failed to rotate API key")),
	});

	// A synchronous reservation prevents concurrent browser calls from replacing
	// a human draft before React has rendered the dialog. No step-up intent is
	// manufactured by the browser adapter.
	const webMcpContext = useRef({
		organizationId,
		offset,
		limit: API_KEYS_PAGE_SIZE,
		busy: false,
	});
	webMcpContext.current = {
		organizationId,
		offset,
		limit: API_KEYS_PAGE_SIZE,
		busy:
			showCreate ||
			pendingAction !== null ||
			rawKeyDialog !== null ||
			rotateMutation.isPending ||
			revokeMutation.isPending ||
			deleteMutation.isPending ||
			rotateResume.intent !== null,
	};
	useWebMcpTools(
		"api-keys",
		() =>
			buildApiKeysWebMcpTools({
				context: () => webMcpContext.current,
				prepareCreate: (draft) => {
					if (webMcpContext.current.busy) return false;
					webMcpContext.current.busy = true;
					setInitialDraft(draft);
					setShowCreate(true);
					return true;
				},
				prepareAction: (action) => {
					if (webMcpContext.current.busy) return false;
					webMcpContext.current.busy = true;
					setPendingAction(action);
					return true;
				},
			}),
		[organizationId, offset],
	);

	const data = listQuery.data;
	const keys = data?.data ?? [];
	const total = data?.pagination.total ?? 0;
	const expiringSummary = expiringQuery.data
		? expiringKeysSummary(
				expiringQuery.data.data,
				EXPIRING_API_KEYS_WINDOW_DAYS,
			)
		: null;

	const actionMutation =
		pendingAction?.type === "rotate"
			? rotateMutation
			: pendingAction?.type === "revoke"
				? revokeMutation
				: deleteMutation;

	const columns = apiKeyColumns(setPendingAction);

	return (
		<>
			{expiringSummary ? (
				<Alert variant="warning">
					<AlertTitle>Keys need rotation</AlertTitle>
					<AlertDescription>{expiringSummary}</AlertDescription>
				</Alert>
			) : null}

			{actionFailure ? (
				<Alert variant="destructive">
					<AlertTitle>The last key action failed</AlertTitle>
					<AlertDescription>{actionFailure}</AlertDescription>
				</Alert>
			) : null}

			<section aria-labelledby="api-key-list-title">
				<ListLayout>
					<SectionHeader>
						<SectionHeading>
							<SectionTitle id="api-key-list-title">
								Keys ({total})
							</SectionTitle>
							<SectionDescription>
								Active keys and keys that no longer work.
							</SectionDescription>
						</SectionHeading>
						<SectionActions>
							<Tooltip>
								<TooltipTrigger
									render={
										<Button
											aria-label="Refresh API keys"
											disabled={listQuery.isFetching}
											onClick={() => void listQuery.refetch()}
											size="icon-sm"
											variant="ghost"
										/>
									}
								>
									{listQuery.isFetching ? (
										<Loader aria-label="Refreshing" size={14} />
									) : (
										<ArrowsClockwise className="size-3.5" />
									)}
								</TooltipTrigger>
								<TooltipContent>Refresh</TooltipContent>
							</Tooltip>
							<Button
								onClick={() => {
									setInitialDraft(null);
									setShowCreate(true);
								}}
								size="sm"
							>
								<Plus className="size-4" />
								Create key
							</Button>
						</SectionActions>
					</SectionHeader>
					<div className="flex flex-wrap gap-3">
						<Select
							items={STATUS_FILTER_ITEMS}
							value={status ?? ""}
							onValueChange={(value) =>
								onFilterChange({
									status: (value || undefined) as ApiKeyFilter["status"],
								})
							}
						>
							<SelectTrigger aria-label="Filter by status" className="min-w-36">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{STATUS_FILTER_ITEMS.map((item) => (
									<SelectItem key={item.value} value={item.value}>
										{item.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select
							items={ENVIRONMENT_FILTER_ITEMS}
							value={environment ?? ""}
							onValueChange={(value) =>
								onFilterChange({
									environment: (value ||
										undefined) as ApiKeyFilter["environment"],
								})
							}
						>
							<SelectTrigger
								aria-label="Filter by environment"
								className="min-w-36"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{ENVIRONMENT_FILTER_ITEMS.map((item) => (
									<SelectItem key={item.value} value={item.value}>
										{item.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
					<Surface tier="panel" className="overflow-hidden">
						{keys.length > 0 ? (
							<Collection
								aria-label="API keys"
								className="rounded-none border-0 lg:hidden"
							>
								{keys.map((apiKey) => (
									<ApiKeyMobileRow
										key={apiKey.id}
										apiKey={apiKey}
										onAction={setPendingAction}
									/>
								))}
							</Collection>
						) : null}
						<DataTable
							className={keys.length > 0 ? "max-lg:hidden" : undefined}
							data={keys}
							columns={columns}
							error={
								listQuery.isError
									? errorMessage(listQuery.error, "The key read failed.")
									: null
							}
							errorTitle="The API key list is unavailable"
							isLoading={listQuery.isPending}
							loadingRows={3}
							onRetry={() => void listQuery.refetch()}
							rowKey="id"
							scrollLabel="API keys"
							tableClassName="w-full [&_[data-slot=table-head]]:px-2 [&_[data-slot=table-cell]]:px-2 [&_[data-slot=table-head]:first-child]:pl-4 [&_[data-slot=table-cell]:first-child]:pl-4 [&_[data-slot=table-head]:last-child]:pr-3 [&_[data-slot=table-cell]:last-child]:pr-3"
							emptyTitle={filtered ? "No matching API keys" : "No API keys"}
							emptyMessage={
								filtered
									? "No keys match these filters. Change or clear a filter to see more."
									: "Create your first API key to get started."
							}
							emptyIcon={<Key className="size-8 text-kumo-subtle" />}
						/>
						{total > 0 ? (
							<Pagination
								className="flex-col items-stretch gap-3 border-t px-4 py-4 sm:flex-row sm:items-center sm:px-6"
								page={page}
								perPage={API_KEYS_PAGE_SIZE}
								totalCount={total}
								setPage={onPageChange}
							>
								<Pagination.Info />
								<Pagination.Controls controls="simple" />
							</Pagination>
						) : null}
					</Surface>
				</ListLayout>
			</section>

			{showCreate ? (
				<CreateKeyDialog
					descopeTenantId={descopeTenantId}
					organizationId={organizationId}
					resume={createResume.intent}
					initialDraft={initialDraft}
					onCreated={(rawKey, name) => {
						setShowCreate(false);
						setRawKeyDialog({ rawKey, name });
						void invalidate();
					}}
					onCancel={() => setShowCreate(false)}
				/>
			) : null}

			{rawKeyDialog ? (
				<RawKeyDialog
					rawKey={rawKeyDialog.rawKey}
					name={rawKeyDialog.name}
					onClose={() => setRawKeyDialog(null)}
				/>
			) : null}

			<ConfirmDialog
				open={pendingAction !== null}
				onOpenChange={(open) => {
					if (open) return;
					actionMutation.reset();
					setActionFailure(null);
					setPendingAction(null);
				}}
				title={keyActionTitle(pendingAction)}
				description={keyActionDescription(pendingAction)}
				confirmLabel={keyActionLabel(pendingAction)}
				pendingLabel="Working…"
				destructive={pendingAction?.type !== "rotate"}
				isPending={actionMutation.isPending}
				confirmDisabled={!pendingAction}
				error={actionMutation.isError ? actionFailure : null}
				onConfirm={() => {
					if (!pendingAction) return;
					setActionFailure(null);
					if (pendingAction.type === "rotate") {
						const keyId = pendingAction.id;
						const name = pendingAction.name;
						// Close the confirmation before the step-up dialog takes focus.
						setPendingAction(null);
						requireStepUp(
							(steppedUpToken) =>
								rotateMutation.mutate({ keyId, steppedUpToken }),
							{ keyId, name } satisfies RotateKeyIntent,
						);
					}
					if (pendingAction.type === "revoke")
						revokeMutation.mutate(pendingAction.id);
					if (pendingAction.type === "delete")
						deleteMutation.mutate(pendingAction.id);
				}}
			/>

			<StepUpDialog />
		</>
	);
}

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

import { Fragment, useContext, useDeferredValue, useId, useState } from "react";
import {
	useMutation,
	useQueryClient,
	useQuery,
	type QueryKey,
} from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { CAPABILITY_SCOPE_METADATA } from "@tedix/mcp-shared/auth/scopes";
import {
	ArrowDown,
	ArrowUp,
	CaretDown,
	CaretRight,
	Plugs,
	Plus,
	TrashSimple,
	Wrench,
} from "@phosphor-icons/react";
import { toast } from "@/components/kumo/toast";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Link } from "@/components/kumo/link";
import { PageSection } from "@/components/kumo/page";
import { Pagination } from "@/components/kumo/pagination";
import { SearchInput } from "@/components/kumo/search-input";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import {
	AppTabTable,
	AppTabHeader,
	AppTabEmpty,
	AppTabError,
	AppTabLoading,
} from "./app-detail-tab-shared";
import { ToolSafetyDialog } from "./app-tool-safety-dialog";
import { ToolCreateDialog } from "./app-tool-create-dialog";
import { AdapterCreateDialog } from "./app-adapter-create-dialog";
import { AdapterBoundSecrets } from "./app-adapter-secret-usage";
import { AdapterSecretsDialog } from "./app-adapter-secret-bindings";
import {
	AdapterPriorityControl,
	AdapterRemoveButton,
} from "./app-adapter-actions";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { relativeTime } from "@/lib/time";
import {
	APPS_MANAGE_DENIED_REASON,
	useCanManageApps,
} from "@/lib/app-permissions";
import {
	APP_TOOLS_PAGE_SIZE,
	appAdaptersListQueryOptions,
	appToolsListQueryOptions,
	osQuery,
	osQueryKeys,
} from "@/lib/os-query-options";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Tooltip for a required scope, read from `CAPABILITY_SCOPE_METADATA` in
 * @tedix/mcp-shared — the catalog that sits beside the scopes the edge
 * enforces, so this page cannot describe a scope that does not exist.
 * An unknown string passes through undescribed rather than being hidden: the
 * resolver can legitimately return a per-app `toolScopes` override that is not
 * in the capability catalog, and hiding it would under-report the requirement.
 */
export function scopeHint(scope: string): string {
	const meta = (
		CAPABILITY_SCOPE_METADATA as Record<string, { description?: string }>
	)[scope];
	return meta?.description
		? `${scope} — ${meta.description}`
		: `${scope} — required to call this tool`;
}

/** Longest query considered when matching; anything past it cannot narrow. */
const MAX_TOOL_QUERY_CHARS = 200;

type AppToolsListResponse = Awaited<ReturnType<typeof osApi.appTools.list>>;
// An absent requiredScopes value means unreported, rather than no access required.
type ToolRowData = AppToolsListResponse["data"][number];
type AdapterRowData = Awaited<
	ReturnType<typeof osApi.appAdapters.list>
>["data"][number];
type PendingReview = Awaited<
	ReturnType<typeof osApi.appTools.listPendingReviews>
>["reviews"][number];
type ReviewInputSchema = PendingReview["after"]["inputSchema"];

/** One input field whose definition differs between the live and held tool. */
export interface InputFieldChange {
	name: string;
	/** Null when the field is new. */
	before: string | null;
	/** Null when the field is removed. */
	after: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function inputFields(schema: ReviewInputSchema) {
	const properties = asRecord(schema?.properties) ?? {};
	const required = new Set(
		Array.isArray(schema?.required)
			? schema.required.filter((name) => typeof name === "string")
			: [],
	);
	return new Map(
		Object.entries(properties).map(([name, field]) => [
			name,
			{ field: asRecord(field) ?? {}, required: required.has(name) },
		]),
	);
}

/** "string, required — Customer email", from one JSON Schema property. */
export function describeInputField(
	field: Record<string, unknown>,
	required: boolean,
): string {
	const type = Array.isArray(field.type)
		? field.type.join(" or ")
		: typeof field.type === "string"
			? field.type
			: "any type";
	const parts = [type, required ? "required" : "optional"];
	if (Array.isArray(field.enum)) {
		parts.push(`one of ${field.enum.map((value) => String(value)).join(", ")}`);
	}
	const summary = parts.join(", ");
	return typeof field.description === "string" && field.description
		? `${summary} — ${field.description}`
		: summary;
}

/**
 * The input fields an owner must look at: added, removed, or changed. A field
 * whose JSON differs in a way the summary does not show still appears, so a
 * nested change is never reported as no change.
 */
export function inputFieldChanges(
	before: ReviewInputSchema,
	after: ReviewInputSchema,
): InputFieldChange[] {
	const old = inputFields(before);
	const next = inputFields(after);
	const names = [...new Set([...old.keys(), ...next.keys()])].sort();
	return names.flatMap((name) => {
		const was = old.get(name);
		const now = next.get(name);
		if (
			was &&
			now &&
			was.required === now.required &&
			JSON.stringify(was.field) === JSON.stringify(now.field)
		) {
			return [];
		}
		const beforeText = was ? describeInputField(was.field, was.required) : null;
		let afterText = now ? describeInputField(now.field, now.required) : null;
		if (beforeText !== null && afterText === beforeText) {
			afterText = `${afterText} (other settings changed)`;
		}
		return [{ name, before: beforeText, after: afterText }];
	});
}

/** Work → Needs you → Approvals, focused on one approval card. */
export function toolReviewApprovalHref(approvalId: string): string {
	return `/work?tab=needs-you&type=approvals&approval=${encodeURIComponent(approvalId)}`;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const WRITE_CAPABILITY_LABELS = {
	read: "Reads only",
	write: "Can change data",
	destructive: "Can delete data",
} as const;

function ToolSafetyBadges({ tool }: { tool: ToolRowData }) {
	const declared = tool.writeCapability
		? WRITE_CAPABILITY_LABELS[tool.writeCapability]
		: null;
	return (
		<>
			{declared ? (
				<Badge
					variant={tool.writeCapability === "read" ? "outline" : "secondary"}
				>
					{declared}
				</Badge>
			) : (
				<Badge
					variant="secondary"
					title="Nobody has declared what this tool does, so approval gates treat it as able to change data."
				>
					Not declared: treated as can change data
				</Badge>
			)}
			{tool.actionType && (
				<Badge variant="outline" title="Declared action type">
					{tool.actionType}
				</Badge>
			)}
			{tool.sensitiveData && (
				<Badge variant="outline">Reads sensitive data</Badge>
			)}
			{tool.publicEgress && (
				<Badge variant="outline">Sends data to the public internet</Badge>
			)}
		</>
	);
}

/** Fields listed per tool before the rest are summarised; schemas can be huge. */
const MAX_DETAIL_FIELDS = 50;

/** Synced rows come back on the next sync, so only hand-made ones can go. */
export function isToolDeletable(tool: {
	schemaSource?: string | null;
}): boolean {
	return !tool.schemaSource || tool.schemaSource === "manual";
}

const SYNCED_TOOL_DELETE_REASON =
	"This tool is synced from its source and would come back on the next sync. Turn it off instead.";

/** "Schema synced 3 hours ago" or "Never synced". */
export function schemaFreshness(syncedAt: string | null | undefined): string {
	if (!syncedAt) return "Never synced";
	const ago = relativeTime(syncedAt);
	return ago ? `Schema synced ${ago}` : "Never synced";
}

function ToolDetail({ tool, id }: { tool: ToolRowData; id: string }) {
	const fields = [...inputFields(tool.inputSchema as ReviewInputSchema)];
	const shown = fields.slice(0, MAX_DETAIL_FIELDS);
	const hasOutput = tool.outputSchema != null;
	return (
		<TableRow>
			<TableCell colSpan={3} className="whitespace-normal bg-kumo-recessed">
				<div id={id} role="region" aria-label={`${tool.title} details`}>
					<Text as="p" role="label" weight="medium" className="mb-1 mt-0">
						Input fields
					</Text>
					{fields.length === 0 ? (
						<Text as="p" role="label" tone="secondary" className="m-0">
							This tool takes no input fields.
						</Text>
					) : (
						<ul className="m-0 list-none space-y-1 p-0">
							{shown.map(([name, { field, required }]) => (
								<li key={name} className="break-words">
									<code>{name}</code>
									{": "}
									{describeInputField(field, required)}
								</li>
							))}
							{fields.length > shown.length && (
								<li>and {fields.length - shown.length} more fields</li>
							)}
						</ul>
					)}
					<Text as="p" role="label" tone="secondary" className="mb-0 mt-2">
						{hasOutput ? "Has an output schema." : "No output schema."}
					</Text>
					<Text as="p" role="label" tone="secondary" className="mb-0 mt-1">
						Schema source:{" "}
						{tool.schemaSource
							? `${tool.schemaSource}${tool.schemaSourceRef ? ` (${tool.schemaSourceRef})` : ""}`
							: "not recorded"}
						{" · "}
						{schemaFreshness(tool.schemaSyncedAt)}
					</Text>
				</div>
			</TableCell>
		</TableRow>
	);
}

function ToolRow({
	tool,
	appId,
	canManage,
	listKey,
	reorder,
}: {
	tool: ToolRowData;
	appId: string;
	canManage: boolean;
	listKey: QueryKey;
	/** Absent when the list cannot be reordered (search or more than one page). */
	reorder?: {
		canMoveUp: boolean;
		canMoveDown: boolean;
		pending: boolean;
		onMove: (direction: -1 | 1) => void;
	};
}) {
	const queryClient = useQueryClient();
	const [expanded, setExpanded] = useState(false);
	const detailId = useId();
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const isEnabled = tool.enabled !== false;
	const deletable = isToolDeletable(tool);
	const toggleMutation = useMutation({
		mutationFn: (checked: boolean) =>
			checked
				? osApi.appTools.enable({ appId, toolId: tool.id })
				: osApi.appTools.disable({ appId, toolId: tool.id }),
		onMutate: async (checked) => {
			await queryClient.cancelQueries({ queryKey: osQueryKeys.appTools() });
			const previous = queryClient.getQueryData<AppToolsListResponse>(listKey);
			queryClient.setQueryData<AppToolsListResponse>(listKey, (old) =>
				old
					? {
							...old,
							data: old.data.map((row) =>
								row.id === tool.id ? { ...row, enabled: checked } : row,
							),
						}
					: old,
			);
			return { previous };
		},
		onError: (_error, _checked, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error("Failed to update tool");
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({
				queryKey: osQuery.mcpServer.previewToolScopes.key({ type: "query" }),
			});
			// The Overview tab renders the same rows via apps.getByIdWithTools.
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
		onSuccess: (_data, checked) => {
			toast.success(`${tool.title} ${checked ? "enabled" : "disabled"}`);
		},
	});

	const deleteMutation = useMutation({
		mutationFn: () => osApi.appTools.delete({ appId, toolId: tool.id }),
		onSuccess: () => {
			queryClient.setQueryData<AppToolsListResponse>(listKey, (old) =>
				old
					? {
							...old,
							data: old.data.filter((row) => row.id !== tool.id),
							pagination: {
								...old.pagination,
								total: Math.max(0, old.pagination.total - 1),
							},
							inventoryTotal: Math.max(0, old.inventoryTotal - 1),
						}
					: old,
			);
			setConfirmingDelete(false);
			toast.success(`${tool.title} deleted`);
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({
				queryKey: osQuery.mcpServer.previewToolScopes.key({ type: "query" }),
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});

	const Caret = expanded ? CaretDown : CaretRight;
	return (
		<Fragment>
			<TableRow>
				<TableCell className="whitespace-normal">
					<div className="flex min-w-0 items-center gap-3">
						<div className="min-w-0 flex-1">
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								<button
									type="button"
									className="inline-flex shrink-0 cursor-pointer items-center border-0 bg-transparent p-0"
									aria-expanded={expanded}
									aria-controls={expanded ? detailId : undefined}
									aria-label={`${expanded ? "Hide" : "Show"} details for ${tool.title}`}
									onClick={() => setExpanded((open) => !open)}
								>
									<Caret size={14} aria-hidden="true" />
								</button>
								<Text
									as="span"
									role="body"
									weight="medium"
									className="min-w-0 max-w-full truncate"
								>
									{tool.title}
								</Text>
								{tool.toolTypeId && (
									<Badge variant="outline" className="max-w-full truncate">
										{tool.toolTypeId}
									</Badge>
								)}
								{tool.visibility === "private" && (
									<Badge variant="secondary">Private</Badge>
								)}
								{tool.widgetRoute && <Badge variant="outline">Widget</Badge>}
								{(tool.requiredScopes ?? []).map((scope) => (
									<Badge
										key={scope}
										title={scopeHint(scope)}
										variant={
											scope === "platform:admin" ? "secondary" : "outline"
										}
									>
										{scope}
									</Badge>
								))}
								{tool.requiredScopes?.length === 0 && (
									<Badge variant="outline">No scope required</Badge>
								)}
							</div>
							{tool.description && (
								<Text
									as="p"
									role="label"
									tone="secondary"
									className="mt-0.5 mb-0 line-clamp-1"
								>
									{tool.description}
								</Text>
							)}
							<ToolSafetyBadges tool={tool} />
						</div>
					</div>
				</TableCell>
				<TableCell className="w-32 text-right">
					<ToolSafetyDialog tool={tool} appId={appId} canManage={canManage} />
				</TableCell>
				<TableCell className="w-32 text-right">
					<div className="flex items-center justify-end gap-2">
						{reorder && (
							<>
								<Button
									type="button"
									variant="outline"
									size="icon-sm"
									aria-label={`Move ${tool.title} up`}
									disabled={!canManage || !reorder.canMoveUp || reorder.pending}
									icon={<ArrowUp size={14} />}
									onClick={() => reorder.onMove(-1)}
								/>
								<Button
									type="button"
									variant="outline"
									size="icon-sm"
									aria-label={`Move ${tool.title} down`}
									disabled={
										!canManage || !reorder.canMoveDown || reorder.pending
									}
									icon={<ArrowDown size={14} />}
									onClick={() => reorder.onMove(1)}
								/>
							</>
						)}
						<Button
							type="button"
							variant="outline"
							size="icon-sm"
							aria-label={`Delete ${tool.title}`}
							title={
								!canManage
									? APPS_MANAGE_DENIED_REASON
									: deletable
										? undefined
										: SYNCED_TOOL_DELETE_REASON
							}
							disabled={!canManage || !deletable}
							icon={<TrashSimple size={14} />}
							onClick={() => setConfirmingDelete(true)}
						/>
						<Switch
							className="shrink-0"
							aria-label={`${isEnabled ? "Disable" : "Enable"} ${tool.title}`}
							checked={isEnabled}
							onCheckedChange={(checked) => toggleMutation.mutate(checked)}
							disabled={!canManage || toggleMutation.isPending}
							title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
						/>
					</div>
					<ConfirmDialog
						open={confirmingDelete}
						onOpenChange={(open) => {
							setConfirmingDelete(open);
							if (!open) deleteMutation.reset();
						}}
						title={`Delete ${tool.title}?`}
						description="Agents and apps can no longer call this tool. This cannot be undone."
						confirmLabel="Delete tool"
						pendingLabel="Deleting…"
						retryLabel="Try again"
						destructive
						isPending={deleteMutation.isPending}
						error={deleteMutation.error}
						onConfirm={() => deleteMutation.mutate()}
					/>
				</TableCell>
			</TableRow>
			{expanded && <ToolDetail tool={tool} id={detailId} />}
		</Fragment>
	);
}

function AdapterRow({
	adapter,
	appId,
	canManage,
}: {
	adapter: AdapterRowData;
	appId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const isEnabled = adapter.enabled !== false;
	const listKey = appAdaptersListQueryOptions(appId).queryKey;
	const adapterLabel = adapter.displayName || adapter.name;

	const toggleMutation = useMutation({
		mutationFn: (checked: boolean) =>
			checked
				? osApi.appAdapters.enable({ appId, adapterId: adapter.id })
				: osApi.appAdapters.disable({ appId, adapterId: adapter.id }),
		onMutate: async (checked) => {
			await queryClient.cancelQueries({ queryKey: osQueryKeys.appAdapters() });
			const previous = queryClient.getQueryData(listKey);
			queryClient.setQueryData(listKey, (old) =>
				old
					? {
							...old,
							data: old.data.map((row) =>
								row.id === adapter.id ? { ...row, enabled: checked } : row,
							),
						}
					: old,
			);
			return { previous };
		},
		onError: (_error, _checked, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error("Failed to update adapter");
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appAdapters() });
		},
		onSuccess: (_data, checked) => {
			toast.success(`${adapterLabel} ${checked ? "enabled" : "disabled"}`);
		},
	});

	return (
		<TableRow>
			<TableCell className="whitespace-normal">
				<div className="flex min-w-0 items-center gap-3">
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
						<Text
							as="span"
							role="body"
							weight="medium"
							className="min-w-0 max-w-full truncate"
						>
							{adapterLabel}
						</Text>
						<Badge variant="outline" className="max-w-full truncate">
							{adapter.adapterType}
						</Badge>
						{adapter.priority != null && adapter.priority > 0 && (
							<Badge variant="outline" className="px-1 py-0">
								P{adapter.priority}
							</Badge>
						)}
					</div>
				</div>
				<AdapterBoundSecrets adapterId={adapter.id} />
				<div className="mt-2">
					<AdapterSecretsDialog
						appId={appId}
						adapterId={adapter.id}
						adapterType={adapter.adapterType}
						adapterLabel={adapterLabel}
						canManage={canManage}
					/>
				</div>
			</TableCell>
			<TableCell className="w-48 text-right">
				<AdapterPriorityControl
					appId={appId}
					adapterId={adapter.id}
					adapterLabel={adapterLabel}
					canManage={canManage}
					priority={adapter.priority}
				/>
			</TableCell>
			<TableCell className="w-16 text-right">
				<Switch
					className="shrink-0"
					aria-label={`${isEnabled ? "Disable" : "Enable"} ${adapterLabel}`}
					checked={isEnabled}
					onCheckedChange={(checked) => toggleMutation.mutate(checked)}
					disabled={!canManage || toggleMutation.isPending}
					title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
				/>
			</TableCell>
			<TableCell className="w-28 text-right">
				<AdapterRemoveButton
					appId={appId}
					adapterId={adapter.id}
					adapterLabel={adapterLabel}
					canManage={canManage}
				/>
			</TableCell>
		</TableRow>
	);
}

// ---------------------------------------------------------------------------
// Held upstream changes
// ---------------------------------------------------------------------------

function ReviewText({ value }: { value: string | null }) {
	return value ? (
		<Text as="p" role="label" className="m-0 whitespace-pre-wrap break-words">
			{value}
		</Text>
	) : (
		<Text as="p" role="label" tone="secondary" className="m-0">
			None
		</Text>
	);
}

function PendingReviewItem({ review }: { review: PendingReview }) {
	const isNew = review.before === null;
	const descriptionChanged =
		isNew || review.before?.description !== review.after.description;
	const fields = inputFieldChanges(
		review.before?.inputSchema ?? null,
		review.after.inputSchema,
	);
	return (
		<li
			className="grid gap-3 rounded-lg border border-kumo-line p-4"
			data-testid="pending-tool-review"
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Text as="span" role="body" weight="medium" className="break-all">
					{review.toolId}
				</Text>
				<Badge variant={isNew ? "secondary" : "outline"}>
					{isNew ? "New tool" : "Changed"}
				</Badge>
				<Badge variant="outline">
					{review.source === "openapi" ? "OpenAPI" : "Upstream MCP server"}
				</Badge>
			</div>
			{descriptionChanged ? (
				<div className="grid gap-2 sm:grid-cols-2">
					{!isNew && (
						<div className="min-w-0">
							<Text as="p" role="label" tone="secondary" className="m-0">
								Description before
							</Text>
							<ReviewText value={review.before?.description ?? null} />
						</div>
					)}
					<div className="min-w-0">
						<Text as="p" role="label" tone="secondary" className="m-0">
							{isNew ? "Description" : "Description after"}
						</Text>
						<ReviewText value={review.after.description} />
					</div>
				</div>
			) : (
				<Text as="p" role="label" tone="secondary" className="m-0">
					Description unchanged.
				</Text>
			)}
			{fields.length > 0 ? (
				<AppTabTable
					label={`Input fields for ${review.toolId}`}
					headings={
						<>
							<TableHead>Input field</TableHead>
							{!isNew && <TableHead>Before</TableHead>}
							<TableHead>{isNew ? "Definition" : "After"}</TableHead>
						</>
					}
				>
					{fields.map((field) => (
						<TableRow key={field.name}>
							<TableCell className="whitespace-normal break-all">
								<Text as="span" role="label" weight="medium">
									{field.name}
								</Text>
							</TableCell>
							{!isNew && (
								<TableCell className="whitespace-normal">
									<ReviewText value={field.before} />
								</TableCell>
							)}
							<TableCell className="whitespace-normal">
								<ReviewText value={field.after} />
							</TableCell>
						</TableRow>
					))}
				</AppTabTable>
			) : (
				<Text as="p" role="label" tone="secondary" className="m-0">
					{isNew ? "Takes no input fields." : "Input fields unchanged."}
				</Text>
			)}
		</li>
	);
}

/**
 * Upstream tool changes held until an owner approves them. Changed tools keep
 * their approved definition live meanwhile; new tools stay hidden.
 */
function PendingToolReviews({ appId }: { appId: string }) {
	const reviews = useQuery({
		...osQuery.appTools.listPendingReviews.queryOptions({ input: { appId } }),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	if (reviews.isError) {
		return (
			<AppTabError title="Held tool changes are unavailable" query={reviews}>
				{reviews.error.message}
			</AppTabError>
		);
	}
	const data = reviews.data;
	if (!data || data.reviews.length === 0) return null;
	return (
		<PageSection aria-labelledby="pending-tool-reviews-title">
			<AppTabHeader
				id="pending-tool-reviews-title"
				title="Changes waiting for review"
				description={
					<>
						The upstream server changed or added these tools. Agents keep using
						the approved version of a changed tool, and new tools stay hidden,
						until an owner approves the change.
					</>
				}
				actions={
					<Badge variant="secondary">
						{data.hasMore ? `${data.reviews.length}+` : data.reviews.length}
					</Badge>
				}
			/>
			{data.approvalId ? (
				<Text as="p" role="body" className="m-0">
					<Link href={toolReviewApprovalHref(data.approvalId)}>
						Open the approval to accept or reject these changes
					</Link>
				</Text>
			) : (
				<Text as="p" role="body" tone="secondary" className="m-0">
					No approval request exists for these changes yet. One is created the
					next time this app's tools are checked.
				</Text>
			)}
			<ul className="m-0 grid list-none gap-3 p-0">
				{data.reviews.map((review) => (
					<PendingReviewItem key={review.rowId} review={review} />
				))}
			</ul>
			{data.hasMore && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					Showing the first {data.reviews.length} changes. The approval lists
					all of them.
				</Text>
			)}
		</PageSection>
	);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function AppToolsPage() {
	const params = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const appId = params.appId ?? "";
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const hasManagePermission = useCanManageApps();
	const canManage = !agent && hasManagePermission;
	return (
		<div className="grid gap-6">
			{!agent && <AppToolInventory appId={appId} canManage={canManage} />}
			<AppAdapters appId={appId} canManage={canManage} />
		</div>
	);
}

function AppToolInventory({
	appId,
	canManage,
}: {
	appId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const [addingTool, setAddingTool] = useState(false);
	const [gatewayQuery, setGatewayQuery] = useState("");
	const [gatewayPage, setGatewayPage] = useState(1);
	const [toolQuery, setToolQuery] = useState("");
	const [toolPage, setToolPage] = useState(1);
	const deferredToolQuery = useDeferredValue(toolQuery.trim());
	const toolsQueryOptions = appToolsListQueryOptions(appId, {
		page: toolPage,
		query: deferredToolQuery || undefined,
	});

	const tools = useQuery({
		...toolsQueryOptions,
		enabled: appId.length > 0,
		staleTime: 30_000,
	});

	const gateway = useQuery({
		...osQuery.mcpServer.previewToolScopes.queryOptions({ input: { appId } }),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	const gatewayTools = Object.entries(gateway.data?.toolScopes ?? {}).filter(
		([name]) => name.toLowerCase().includes(gatewayQuery.trim().toLowerCase()),
	);
	const currentGatewayPage = Math.min(
		gatewayPage,
		Math.max(1, Math.ceil(gatewayTools.length / APP_TOOLS_PAGE_SIZE)),
	);

	const toolRows = tools.data?.data ?? [];
	const undeclaredToolCount = toolRows.filter((t) => !t.writeCapability).length;

	// `pagination.total` is the exact search result count. `inventoryTotal`
	// remains the exact unfiltered count, so filtering never rewrites inventory.
	const toolTotal = tools.data?.pagination.total ?? 0;
	const inventoryTotal = tools.data?.inventoryTotal ?? 0;
	const toolPageCount = Math.max(1, Math.ceil(toolTotal / APP_TOOLS_PAGE_SIZE));
	// Clamped rather than reset, so a shrinking result set (a search, a delete)
	// cannot strand the collection on a page that no longer exists.
	const currentToolPage = Math.min(toolPage, toolPageCount);

	// The server stores each tool's position as its index in the list it is
	// sent, so an order is only well defined when this list is the whole
	// inventory: one page, no search.
	const canReorder =
		canManage &&
		!deferredToolQuery &&
		inventoryTotal > 1 &&
		inventoryTotal <= APP_TOOLS_PAGE_SIZE &&
		toolRows.length === inventoryTotal;
	const reorderMutation = useMutation({
		mutationFn: (toolIds: string[]) =>
			osApi.appTools.reorder({ appId, toolIds }),
		onError: (error) => toast.error(errorMessage(error)),
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});
	const moveTool = (index: number, direction: -1 | 1) => {
		const ids = toolRows.map((row) => row.id);
		const target = index + direction;
		if (target < 0 || target >= ids.length) return;
		const moved = ids.splice(index, 1)[0];
		if (moved === undefined) return;
		ids.splice(target, 0, moved);
		reorderMutation.mutate(ids);
	};

	return (
		<>
			{canManage && <PendingToolReviews appId={appId} />}
			<PageSection aria-labelledby="app-tools-title">
				<AppTabHeader
					id="app-tools-title"
					title="Direct tools"
					description={
						<>
							Tools configured directly on this app. A gateway can also compose
							tools from other apps and the host.
						</>
					}
					actions={
						<div className="flex min-w-0 items-center gap-2 sm:shrink-0">
							{inventoryTotal > 0 && (
								<SearchInput
									aria-label="Search MCP tools"
									containerClassName="w-full sm:w-56"
									onChange={(event) => {
										setToolQuery(
											event.target.value.slice(0, MAX_TOOL_QUERY_CHARS),
										);
										setToolPage(1);
									}}
									placeholder="Search tools"
									value={toolQuery}
								/>
							)}
							{/*
							 * The inventory count, not the length of what one request
							 * returned: past the fetch limit the two differ, and the
							 * badge used to report the smaller number as if it were the
							 * whole app.
							 */}
							<Button
								size="sm"
								variant="outline"
								icon={<Plus size={14} />}
								title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
								disabled={!canManage}
								onClick={() => setAddingTool(true)}
							>
								Add tool
							</Button>
							<Badge variant="secondary">
								{tools.data
									? deferredToolQuery
										? `${toolTotal} of ${inventoryTotal}`
										: inventoryTotal
									: "—"}
							</Badge>
						</div>
					}
				/>
				<ToolCreateDialog
					appId={appId}
					open={addingTool}
					onOpenChange={setAddingTool}
				/>
				{tools.isPending && <AppTabLoading label="Loading tools" />}
				{tools.isError && (
					<AppTabError title="Tools are unavailable" query={tools}>
						{tools.error.message}
					</AppTabError>
				)}
				{/*
				 * One empty state, two claims. Only the unfiltered branch may say the
				 * app has no tools, and it can only be reached when the server's
				 * exact `total` is zero; a search that found nothing reports its own
				 * reach instead of the app's inventory.
				 */}
				{tools.data && toolRows.length === 0 && (
					<AppTabEmpty
						icon={<Wrench size={20} />}
						title={
							deferredToolQuery
								? "No matching tools"
								: "No direct tools configured"
						}
						description={
							deferredToolQuery
								? `No tool in this app's ${inventoryTotal}-tool inventory matches this search.`
								: "No direct tools configured for this app. This does not mean its gateway has no tools."
						}
					/>
				)}
				{toolRows.length > 0 && (
					<Text as="p" role="label" tone="secondary" className="m-0">
						{undeclaredToolCount === 0
							? "All tools on this page declare what they do."
							: `${undeclaredToolCount} of ${toolRows.length} tools on this page ${undeclaredToolCount === 1 ? "has" : "have"} no declaration and ${undeclaredToolCount === 1 ? "is" : "are"} treated as able to change data.`}
					</Text>
				)}
				{toolRows.length > 0 && (
					<AppTabTable
						label="Direct tools"
						headings={
							<>
								<TableHead>Tool</TableHead>
								<TableHead className="text-right">Safety</TableHead>
								<TableHead className="text-right">Actions</TableHead>
							</>
						}
					>
						{toolRows.map((tool, index) => (
							<ToolRow
								key={tool.id}
								tool={tool}
								appId={appId}
								canManage={canManage}
								listKey={toolsQueryOptions.queryKey}
								reorder={
									canReorder
										? {
												canMoveUp: index > 0,
												canMoveDown: index < toolRows.length - 1,
												pending: reorderMutation.isPending,
												onMove: (direction) => moveTool(index, direction),
											}
										: undefined
								}
							/>
						))}
					</AppTabTable>
				)}
				{toolPageCount > 1 && (
					<Pagination
						className="flex-col items-stretch gap-3 sm:flex-row sm:items-center"
						page={currentToolPage}
						perPage={APP_TOOLS_PAGE_SIZE}
						totalCount={toolTotal}
						setPage={setToolPage}
					>
						<Pagination.Info />
						<Pagination.Controls controls="simple" />
					</Pagination>
				)}
			</PageSection>

			<PageSection aria-labelledby="gateway-tools-title">
				<AppTabHeader
					id="gateway-tools-title"
					title="Gateway tools"
					description={
						<>
							Configured tools from this app and its composed apps.
							Host-generated tools and your connection's granted access can
							differ; this is not a connection health check.
						</>
					}
					actions={
						<Badge variant="secondary">
							{gateway.data ? gateway.data.toolCount : "—"}
						</Badge>
					}
				/>
				{gateway.isPending && <AppTabLoading label="Loading gateway preview" />}
				{gateway.isError && (
					<AppTabError title="Gateway preview is unavailable" query={gateway}>
						{gateway.error.message}
					</AppTabError>
				)}
				{gateway.data && (
					<>
						{!gateway.data.complete && (
							<Alert>
								<AlertTitle>Partial gateway inventory</AlertTitle>
								<AlertDescription>
									Some sources could not be included:{" "}
									{gateway.data.skippedSources
										.map((source) => source.slug)
										.join(", ")}
									.
								</AlertDescription>
							</Alert>
						)}
						<SearchInput
							aria-label="Search gateway tools"
							placeholder="Search gateway tools"
							value={gatewayQuery}
							onChange={(event) => {
								setGatewayQuery(
									event.target.value.slice(0, MAX_TOOL_QUERY_CHARS),
								);
								setGatewayPage(1);
							}}
						/>
						{gatewayTools.length === 0 && (
							<AppTabEmpty
								icon={<Wrench size={20} />}
								title={
									gatewayQuery
										? "No matching gateway tools"
										: "No configured tools found in this preview"
								}
								description={
									gatewayQuery
										? "No tool name in the preview matches this search."
										: "Host-generated tools may still be available."
								}
							/>
						)}
						<AppTabTable
							label="Gateway tools"
							headings={
								<>
									<TableHead>Tool</TableHead>
									<TableHead>Required access</TableHead>
								</>
							}
						>
							{gatewayTools
								.slice(
									(currentGatewayPage - 1) * APP_TOOLS_PAGE_SIZE,
									currentGatewayPage * APP_TOOLS_PAGE_SIZE,
								)
								.map(([name, scopes]) => (
									<TableRow key={name}>
										<TableCell className="whitespace-normal break-all">
											<Text as="span">{name}</Text>
										</TableCell>
										<TableCell className="whitespace-normal">
											<div className="flex flex-wrap gap-2">
												{scopes.map((scope) => (
													<Badge
														key={scope}
														variant="outline"
														title={scopeHint(scope)}
													>
														{scope}
													</Badge>
												))}
											</div>
										</TableCell>
									</TableRow>
								))}
						</AppTabTable>
						{gatewayTools.length > APP_TOOLS_PAGE_SIZE && (
							<Pagination
								page={currentGatewayPage}
								perPage={APP_TOOLS_PAGE_SIZE}
								totalCount={gatewayTools.length}
								setPage={setGatewayPage}
							>
								<Pagination.Info />
								<Pagination.Controls controls="simple" />
							</Pagination>
						)}
					</>
				)}
			</PageSection>
		</>
	);
}

function AppAdapters({
	appId,
	canManage,
}: {
	appId: string;
	canManage: boolean;
}) {
	const [addingAdapter, setAddingAdapter] = useState(false);
	const adapters = useQuery({
		...appAdaptersListQueryOptions(appId),
		enabled: appId.length > 0,
		staleTime: 30_000,
	});
	const adapterRows = adapters.data?.data ?? [];
	return (
		<PageSection aria-labelledby="app-adapters-title">
			<AppTabHeader
				id="app-adapters-title"
				title="Adapters"
				description="Execution adapters available to route tool calls."
				actions={
					<>
						<Badge variant="secondary">
							{adapters.data
								? adapterRows.filter((adapter) => adapter.enabled !== false)
										.length
								: "—"}
						</Badge>
						<Button
							size="sm"
							variant="outline"
							icon={<Plus size={14} />}
							title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
							disabled={!canManage}
							onClick={() => setAddingAdapter(true)}
						>
							Add adapter
						</Button>
					</>
				}
			/>
			<AdapterCreateDialog
				appId={appId}
				open={addingAdapter}
				onOpenChange={setAddingAdapter}
			/>
			{adapters.isPending && <AppTabLoading label="Loading adapters" />}
			{adapters.isError && (
				<AppTabError title="Adapters are unavailable" query={adapters}>
					{adapters.error.message}
				</AppTabError>
			)}
			{adapters.data && adapterRows.length === 0 && (
				<AppTabEmpty
					icon={<Plugs size={20} />}
					title="No adapters configured"
					description="No adapters configured for this app."
				/>
			)}
			{adapterRows.length > 0 && (
				<AppTabTable
					label="Adapters"
					headings={
						<>
							<TableHead>Adapter</TableHead>
							<TableHead className="text-right">Priority</TableHead>
							<TableHead className="text-right">Enabled</TableHead>
							<TableHead className="text-right">
								<span className="sr-only">Remove</span>
							</TableHead>
						</>
					}
				>
					{adapterRows.map((adapter) => (
						<AdapterRow
							key={adapter.id}
							adapter={adapter}
							appId={appId}
							canManage={canManage}
						/>
					))}
				</AppTabTable>
			)}
		</PageSection>
	);
}

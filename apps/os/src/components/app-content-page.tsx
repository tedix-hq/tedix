/**
 * /apps/$appId/content — content-source sync management.
 *
 * The source list refetches every 30s while mounted so sync status
 * transitions land without a reload; a pending→success/failed transition is
 * surfaced as a toast. Source removal is optimistic on the generated key.
 * The sync interval is a field of `app.metadata.contentConfig`, written
 * through `apps.update` and read back through the one app-record entry
 * (`apps.getByIdWithTools`).
 *
 * Write affordances render disabled without `apps:update` — mirroring the
 * server's `AUTHZ.appsWrite` gates, never replacing them.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import { ArrowsClockwise, FileText, Plus, Trash } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { toast } from "@/components/kumo/toast";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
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
import { LoadError, Alert, AlertDescription } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Loader } from "@/components/kumo/loader";
import { PageSection } from "@/components/kumo/page";
import { KumoSelect, SelectItem } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import {
	AppTabTable,
	AppTabHeader,
	AppTabEmpty,
	AppTabError,
	AppTabLoading,
	AppTabDate,
} from "./app-detail-tab-shared";
import { osApi } from "@/lib/api";
import {
	APPS_MANAGE_DENIED_REASON,
	useCanManageApps,
} from "@/lib/app-permissions";
import {
	appDetailQueryOptions,
	contentSourcesQueryOptions,
} from "@/lib/query-options/apps";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

type SyncInterval = "daily" | "weekly" | "monthly" | "disabled";

const STATUS_BADGE: Record<string, { variant: BadgeVariant; label: string }> = {
	pending: { variant: "outline", label: "Pending" },
	success: { variant: "success", label: "Synced" },
	failed: { variant: "error", label: "Failed" },
	stale: { variant: "secondary", label: "Stale" },
};

export const SOURCE_TYPE_LABELS = {
	webpage: "Webpage",
	website: "Website",
	sitemap: "Sitemap",
	rss: "RSS feed",
	manual: "Manual",
	pdf: "PDF",
} as const;

type SourceType = keyof typeof SOURCE_TYPE_LABELS;

const SOURCE_TYPES = Object.keys(SOURCE_TYPE_LABELS) as [
	SourceType,
	...SourceType[],
];

type SourceRowData = Awaited<
	ReturnType<typeof osApi.content.listSources>
>["sources"][number];

export function AppContentPage() {
	const params = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const appId = params.appId ?? "";
	const queryClient = useQueryClient();
	const canManage = useCanManageApps();

	const detail = useQuery({
		...appDetailQueryOptions(appId),
		enabled: appId.length > 0,
		staleTime: 60_000,
	});
	const app = detail.data?.app ?? null;
	const metadata: AppMetadata | null = app?.metadata ?? null;
	const syncInterval: SyncInterval =
		metadata?.contentConfig?.syncInterval ?? "disabled";

	const syncIntervalMutation = useMutation({
		mutationFn: (value: SyncInterval) =>
			osApi.apps.update({
				appId,
				metadata: {
					...metadata,
					contentConfig: {
						...metadata?.contentConfig,
						syncInterval: value,
					},
				},
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
			toast.success("Sync interval updated");
		},
		onError: (error) => {
			toast.error(
				errorMessage(error, "The sync interval could not be updated."),
			);
		},
	});

	const sources = useQuery({
		...contentSourcesQueryOptions(appId),
		enabled: appId.length > 0,
		staleTime: 30_000,
		refetchInterval: 30_000,
	});
	const sourceRows = sources.data?.sources ?? [];

	// Track status transitions to notify on sync completion. Only
	// transitions FROM "pending" toast — the initial load stays silent.
	const prevStatusRef = useRef<Map<string, string | null>>(new Map());
	useEffect(() => {
		const prev = prevStatusRef.current;
		for (const source of sourceRows) {
			const prevStatus = prev.get(source.id);
			if (prevStatus === "pending" && source.lastIngestStatus === "success") {
				toast.success(
					`"${source.title || source.sourceUrl}" synced successfully (${source.documentCount ?? 0} sections)`,
				);
			} else if (
				prevStatus === "pending" &&
				source.lastIngestStatus === "failed"
			) {
				toast.error(
					`"${source.title || source.sourceUrl}" sync failed: ${source.lastError ?? "Unknown error"}`,
				);
			}
		}
		const next = new Map<string, string | null>();
		for (const source of sourceRows) {
			next.set(source.id, source.lastIngestStatus);
		}
		prevStatusRef.current = next;
	}, [sourceRows]);

	const ingestAllMutation = useMutation({
		mutationFn: () => osApi.content.ingestAll({ appId }),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appContentSources(),
			});
			toast.success("Sync started for all sources");
		},
		onError: (error) => {
			toast.error(errorMessage(error, "Sync could not be started."));
		},
	});

	return (
		<PageSection aria-labelledby="app-content-sources-title">
			<AppTabHeader
				id="app-content-sources-title"
				title={
					<span className="flex flex-wrap items-center gap-2">
						Content sources{" "}
						<Badge variant="secondary">
							{sources.data ? sourceRows.length : "—"}
						</Badge>
					</span>
				}
				description="Sources added to this app's content index."
				actions={
					<>
						<span title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}>
							<KumoSelect<SyncInterval>
								value={syncInterval}
								onValueChange={(value) => {
									if (value) syncIntervalMutation.mutate(value as SyncInterval);
								}}
								disabled={
									!canManage ||
									!detail.isSuccess ||
									syncIntervalMutation.isPending
								}
								aria-label="Content sync interval"
								className="w-full sm:w-[130px]"
								size="sm"
								items={{
									daily: "Daily",
									weekly: "Weekly",
									monthly: "Monthly",
									disabled: "Manual only",
								}}
							/>
						</span>
						{sourceRows.length > 0 && (
							<Button
								variant="outline"
								size="sm"
								onClick={() => ingestAllMutation.mutate()}
								disabled={!canManage || ingestAllMutation.isPending}
								title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
								icon={
									ingestAllMutation.isPending ? (
										<Loader aria-label="Syncing" size={14} />
									) : (
										<ArrowsClockwise size={14} />
									)
								}
							>
								Sync all
							</Button>
						)}
						<AddSourceDialog appId={appId} canManage={canManage} />
					</>
				}
			/>

			{detail.isPending ? (
				<AppTabLoading label="Loading content settings" />
			) : detail.isError ? (
				<LoadError
					error={detail.error}
					onRetry={() => detail.refetch()}
					retrying={detail.isFetching}
					title="Content settings could not be loaded"
					help={
						detail.data
							? "Showing earlier settings. Sync scheduling stays paused."
							: "Sync scheduling is unavailable. Try again in a moment."
					}
				/>
			) : null}

			{sources.isPending && <AppTabLoading label="Loading content sources" />}
			{sources.isError &&
				(sources.data ? (
					<LoadError
						title={<>Content sources may be stale</>}
						error={sources.error}
						onRetry={() => {
							void sources.refetch();
						}}
						retrying={sources.isFetching}
						help="Showing the last loaded inventory."
					/>
				) : (
					<AppTabError title="Content sources are unavailable" query={sources}>
						{errorMessage(
							sources.error,
							"The content source list could not be read.",
						)}
					</AppTabError>
				))}

			{sources.data && !sources.isError && sourceRows.length === 0 && (
				<AppTabEmpty
					title="No content sources yet"
					description="Add one to start syncing content."
					icon={<FileText size={20} />}
				>
					<AddSourceDialog
						appId={appId}
						canManage={canManage}
						buttonVariant="outline"
					/>
				</AppTabEmpty>
			)}

			{sourceRows.length > 0 && (
				<AppTabTable
					label="Content sources"
					headings={
						<>
							<TableHead>Source</TableHead>
							<TableHead className="w-24 text-right">
								<span className="sr-only">Actions</span>
							</TableHead>
						</>
					}
					className="table-fixed"
				>
					{sourceRows.map((source) => (
						<SourceRow
							key={source.id}
							source={source}
							appId={appId}
							canManage={canManage}
						/>
					))}
				</AppTabTable>
			)}
		</PageSection>
	);
}

export function SourceRow({
	source,
	appId,
	canManage,
}: {
	source: SourceRowData;
	appId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const listKey = contentSourcesQueryOptions(appId).queryKey;

	const ingestMutation = useMutation({
		mutationFn: () =>
			osApi.content.ingestSource({ appId, sourceId: source.id }),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appContentSources(),
			});
			toast.success("Sync started");
		},
		onError: (error) => {
			toast.error(errorMessage(error, "Sync could not be started."));
		},
	});

	const removeMutation = useMutation({
		mutationFn: () =>
			osApi.content.removeSource({ appId, sourceId: source.id }),
		onMutate: async () => {
			await queryClient.cancelQueries({
				queryKey: osQueryKeys.appContentSources(),
			});
			const previous = queryClient.getQueryData(listKey);
			queryClient.setQueryData(listKey, (old) =>
				old
					? {
							...old,
							sources: old.sources.filter((row) => row.id !== source.id),
						}
					: old,
			);
			return { previous };
		},
		onError: (_error, _vars, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error("Failed to remove source");
		},
		onSettled: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appContentSources(),
			});
		},
		onSuccess: () => {
			toast.success("Source removed");
		},
	});

	const statusInfo = STATUS_BADGE[source.lastIngestStatus ?? "pending"] ?? {
		variant: "outline" as const,
		label: "Pending",
	};

	return (
		<TableRow>
			<TableCell className="min-w-0 whitespace-normal">
				<div className="min-w-0 flex-1">
					<div className="flex min-w-0 flex-wrap items-center gap-2">
						<Text
							as="span"
							role="body"
							weight="medium"
							className="min-w-0 max-w-full truncate"
						>
							{source.title || source.sourceUrl}
						</Text>
						<Badge variant="outline">
							{SOURCE_TYPE_LABELS[source.sourceType as SourceType] ??
								source.sourceType}
						</Badge>
						<Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
					</div>
					{source.title && (
						<Text
							as="p"
							role="label"
							tone="mono-secondary"
							className="mt-0.5 mb-0 truncate"
						>
							{source.sourceUrl}
						</Text>
					)}

					<Text
						as="p"
						role="label"
						tone="secondary"
						className="mt-2 mb-0 flex flex-wrap gap-x-3 gap-y-1"
					>
						{source.documentCount != null && (
							<span>{source.documentCount} sections</span>
						)}
						{source.lastIngestedAt && (
							<span>
								Last synced <AppTabDate value={source.lastIngestedAt} />
							</span>
						)}
					</Text>

					{source.lastError && source.lastIngestStatus === "failed" && (
						<Text
							as="p"
							role="label"
							tone="error"
							className="mt-1 mb-0 line-clamp-1"
						>
							{source.lastError}
						</Text>
					)}
				</div>
			</TableCell>

			<TableCell>
				<div className="flex justify-end gap-1">
					<Button
						variant="ghost"
						size="sm"
						aria-label={`Sync ${source.title || source.sourceUrl}`}
						onClick={() => ingestMutation.mutate()}
						disabled={!canManage || ingestMutation.isPending}
						title={canManage ? "Sync" : APPS_MANAGE_DENIED_REASON}
						icon={
							ingestMutation.isPending ? (
								<Loader aria-label="Syncing" size={14} />
							) : (
								<ArrowsClockwise size={14} />
							)
						}
					/>
					<AlertDialog>
						<AlertDialogTrigger
							render={
								<Button
									variant="ghost"
									size="sm"
									className="text-kumo-danger hover:text-kumo-danger"
									aria-label="Remove source"
									disabled={!canManage || removeMutation.isPending}
									title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
									icon={<Trash size={14} />}
								/>
							}
						/>
						<AlertDialogContent>
							<AlertDialogHeader>
								<AlertDialogTitle>Remove content source?</AlertDialogTitle>
								<AlertDialogDescription>
									This will remove the source and its synced content. This
									action cannot be undone.
								</AlertDialogDescription>
							</AlertDialogHeader>
							<AlertDialogFooter>
								<AlertDialogCancel>Cancel</AlertDialogCancel>
								<AlertDialogAction onClick={() => removeMutation.mutate()}>
									Remove
								</AlertDialogAction>
							</AlertDialogFooter>
						</AlertDialogContent>
					</AlertDialog>
				</div>
			</TableCell>
		</TableRow>
	);
}

// =============================================================================
// ADD SOURCE DIALOG
// =============================================================================

const AddSourceSchema = z.object({
	sourceUrl: z.string().url("Must be a valid URL"),
	sourceType: z.enum(SOURCE_TYPES).default("webpage"),
	title: z.string().max(200).optional().or(z.literal("")),
});

function AddSourceDialog({
	appId,
	canManage,
	buttonVariant = "default",
}: {
	appId: string;
	canManage: boolean;
	buttonVariant?: "default" | "outline";
}) {
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);

	const addMutation = useMutation({
		mutationFn: (values: {
			sourceUrl: string;
			sourceType: SourceType;
			title?: string;
		}) =>
			osApi.content.addSource({
				appId,
				sourceUrl: values.sourceUrl,
				sourceType: values.sourceType,
				title: values.title || undefined,
			}),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.appContentSources(),
			});
			toast.success("Source added");
			setOpen(false);
			form.reset();
		},
		onError: (error) => {
			toast.error(errorMessage(error, "The source could not be added."));
		},
	});

	const form = useZodForm({
		schema: AddSourceSchema,
		defaultValues: {
			sourceUrl: "",
			sourceType: "webpage" as const,
			title: "",
		},
		onSubmit: ({ value }) => {
			addMutation.mutate(value);
		},
	});

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger
				render={
					<Button
						variant={buttonVariant}
						size="sm"
						disabled={!canManage}
						title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
						icon={<Plus size={14} />}
					/>
				}
			>
				Add source
			</DialogTrigger>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>Add content source</DialogTitle>
				</DialogHeader>
				<form
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						form.handleSubmit();
					}}
					className="space-y-4"
				>
					<FormField form={form} name="sourceUrl" label="URL">
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="https://docs.example.com"
							/>
						)}
					</FormField>

					<FormField form={form} name="sourceType" label="Source type">
						{(field, meta) => (
							<FormSelect
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="Select type"
							>
								{SOURCE_TYPES.map((type) => (
									<SelectItem key={type} value={type}>
										{SOURCE_TYPE_LABELS[type]}
									</SelectItem>
								))}
							</FormSelect>
						)}
					</FormField>

					<FormField form={form} name="title" label="Title" optional>
						{(field, meta) => (
							<FormInput
								field={field}
								id={meta.id}
								descriptionId={meta.descriptionId}
								errorId={meta.errorId}
								placeholder="Documentation"
							/>
						)}
					</FormField>

					{addMutation.isError ? (
						<Alert variant="destructive">
							<AlertDescription>
								{errorMessage(
									addMutation.error,
									"The source could not be added.",
								)}
							</AlertDescription>
						</Alert>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<form.Subscribe selector={(state) => state.canSubmit}>
							{(canSubmit) => (
								<Button
									type="submit"
									disabled={!canSubmit || addMutation.isPending}
								>
									{addMutation.isPending ? "Adding..." : "Add source"}
								</Button>
							)}
						</form.Subscribe>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

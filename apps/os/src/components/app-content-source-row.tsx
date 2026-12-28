import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowsClockwise, Trash } from "@phosphor-icons/react";
import { toast } from "@/components/kumo/toast";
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
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { Text } from "@/components/kumo/text";
import { TableCell, TableRow } from "@/components/kumo/table";
import { AppTabDate } from "./app-detail-tab-shared";
import {
	SOURCE_TYPE_LABELS,
	type SourceType,
} from "./app-content-source-types";
import { osApi } from "@/lib/api";
import { APPS_MANAGE_DENIED_REASON } from "@/lib/app-permissions";
import { contentSourcesQueryOptions } from "@/lib/query-options/apps";
import { osQueryKeys } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

const STATUS_BADGE: Record<string, { variant: BadgeVariant; label: string }> = {
	pending: { variant: "outline", label: "Pending" },
	success: { variant: "success", label: "Synced" },
	failed: { variant: "error", label: "Failed" },
	stale: { variant: "secondary", label: "Stale" },
};

type SourceRowData = Awaited<
	ReturnType<typeof osApi.content.listSources>
>["sources"][number];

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
						<Text as="span" role="body" className="min-w-0 max-w-full truncate">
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
									aria-label={`Remove source ${source.title || source.sourceUrl}`}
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
									This will remove{" "}
									<strong className="wrap-anywhere">
										{source.title || source.sourceUrl}
									</strong>{" "}
									and its synced content. This action cannot be undone.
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

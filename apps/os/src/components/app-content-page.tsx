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
import { ArrowsClockwise, FileText } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { toast } from "@/components/kumo/toast";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { PageSection } from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { TableHead } from "@/components/kumo/table";
import { AddSourceDialog } from "./app-content-add-source-dialog";
import { SourceRow } from "./app-content-source-row";
import {
	AppTabTable,
	AppTabHeader,
	AppTabEmpty,
	AppTabError,
	AppTabLoading,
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

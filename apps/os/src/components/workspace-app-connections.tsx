import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, LoadError } from "@/components/kumo/alert";
import { LoadingArea } from "@/components/loading-area";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { availabilityLabel } from "@/components/workspace-resource-labels";
import { WorkspaceListRow } from "@/components/workspace-list-row";
import { osApi } from "@/lib/api";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import {
	type AppConnectionRow,
	appConnectionRows,
} from "./workspace-app-connection-rows";
import { WorkspaceAppTriggers } from "./workspace-app-triggers";

const STATUS_BADGE: Record<
	AppConnectionRow["status"],
	{ variant: "secondary" | "error" | "outline" }
> = {
	connected: { variant: "secondary" },
	needs_connection: { variant: "error" },
	not_attached: { variant: "outline" },
};

function statusLabel(row: AppConnectionRow): string {
	if (row.status === "not_attached") return "Nothing attached";
	return availabilityLabel(row.resource?.availability?.status);
}

/**
 * The name to save for a renamed connection: trimmed, or null when there is
 * nothing to save (empty, unchanged, or longer than a name may be).
 */
function connectionRenameName(current: string, draft: string): string | null {
	const name = draft.trim();
	return name && name !== current && name.length <= 120 ? name : null;
}

/**
 * What a workspace app uses, in plain words: one row per declared resource
 * with how the code refers to it, what it may do, and whether it is ready.
 * Connect opens the workspace's connected-apps list, where the account
 * behind a resource is connected or reconnected. Rename changes the name
 * the workspace shows for a resource; Remove takes it out of the workspace,
 * for every app that used it, and leaves the connected account alone.
 */
export function WorkspaceAppConnections({
	workspaceId,
	gadgetId,
	onConnect,
}: {
	workspaceId: string;
	gadgetId: string;
	onConnect: () => void;
}) {
	const detail = useQuery(
		canvasGadgetDetailQueryOptions(workspaceId, gadgetId),
	);
	const resources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const manifest = detail.data?.currentRevision?.manifest;
	const rows = appConnectionRows(manifest, resources.data?.items ?? []);
	const loadError = detail.isError || resources.isError;
	const loading = !loadError && (detail.isPending || resources.isPending);
	const capabilities = manifest?.capabilities ?? [];
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState<{
		slot: string;
		action: "rename" | "remove";
	} | null>(null);
	const [draft, setDraft] = useState("");
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
		});
	const rename = useMutation({
		mutationFn: (input: {
			resourceId: string;
			name: string;
			expectedUpdatedAt: string;
		}) => osApi.osWorkspaces.resources.rename({ workspaceId, ...input }),
		onSuccess: () => setEditing(null),
		onSettled: refresh,
	});
	const remove = useMutation({
		mutationFn: (input: { resourceId: string; expectedUpdatedAt: string }) =>
			osApi.osWorkspaces.resources.remove({ workspaceId, ...input }),
		onSuccess: () => setEditing(null),
		onSettled: refresh,
	});
	const busy = rename.isPending || remove.isPending;
	const start = (row: AppConnectionRow, action: "rename" | "remove") => {
		rename.reset();
		remove.reset();
		setDraft(row.label);
		setEditing({ slot: row.slot, action });
	};
	return (
		<section className="grid gap-3" data-app-connections>
			<WorkspaceAppTriggers workspaceId={workspaceId} gadgetId={gadgetId} />
			<SectionEyebrow
				title="Used by this app"
				count={detail.data ? rows.length : undefined}
				actions={
					<Button size="sm" variant="outline" onClick={onConnect}>
						Connect an app
					</Button>
				}
			/>
			{loadError ? (
				<LoadError
					error={detail.error ?? resources.error}
					onRetry={() => Promise.all([detail.refetch(), resources.refetch()])}
					retrying={detail.isFetching || resources.isFetching}
					title="What this app uses could not be loaded"
				/>
			) : loading ? (
				<LoadingArea className="h-16" label="Loading what this app uses" />
			) : null}
			{!loadError && !loading && detail.data && rows.length === 0 ? (
				<Text as="p" role="body" tone="secondary" className="m-0">
					This app uses no external resources. Declare one under{" "}
					<code>resourceGrants</code> in manifest.json.
				</Text>
			) : null}
			{rows.length > 0 ? (
				<Collection aria-label="Resources this app uses">
					{rows.map((row) => {
						const resource = row.resource;
						const action = editing?.slot === row.slot ? editing.action : null;
						const newName = connectionRenameName(row.label, draft);
						return (
							<WorkspaceListRow
								key={row.slot}
								data-app-connection={row.slot}
								className="flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between"
							>
								<div className="min-w-0 flex-1">
									{resource && action === "rename" ? (
										<form
											className="flex flex-wrap items-center gap-1.5"
											onSubmit={(event) => {
												event.preventDefault();
												if (!newName) return;
												rename.mutate({
													resourceId: resource.id,
													name: newName,
													expectedUpdatedAt: resource.updatedAt,
												});
											}}
										>
											<Input
												autoFocus
												size="sm"
												aria-label={`New name for ${row.label}`}
												className="min-w-40 flex-1"
												maxLength={120}
												value={draft}
												onChange={(event) => setDraft(event.target.value)}
											/>
											<Button
												type="submit"
												size="sm"
												disabled={busy || !newName}
											>
												Save
											</Button>
											<Button
												type="button"
												size="sm"
												variant="ghost"
												onClick={() => setEditing(null)}
											>
												Cancel
											</Button>
										</form>
									) : (
										<Text as="p" role="body" className="m-0 truncate">
											{row.label}
										</Text>
									)}
									<Text
										as="p"
										role="label"
										tone="secondary"
										className="m-0 truncate"
									>
										Referenced in code as <code>{row.slot}</code> · Can{" "}
										{row.operations.join(", ")}
									</Text>
									{resource?.availability?.reason &&
									row.status === "needs_connection" ? (
										<Text
											as="p"
											role="label"
											tone="error"
											className="mt-1 mb-0 leading-relaxed"
										>
											{resource.availability.reason}
										</Text>
									) : null}
									{action === "remove" ? (
										<Text
											as="p"
											role="label"
											tone="secondary"
											className="mt-1 mb-0 leading-relaxed"
										>
											Remove {row.label} from this workspace? Apps here stop
											reaching it. The connected account stays connected.
										</Text>
									) : null}
								</div>
								<div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
									<Badge variant={STATUS_BADGE[row.status].variant}>
										{statusLabel(row)}
									</Badge>
									{row.status === "needs_connection" ? (
										<Button size="sm" variant="secondary" onClick={onConnect}>
											Connect
										</Button>
									) : null}
									{resource && action === "remove" ? (
										<>
											<Button
												size="sm"
												variant="destructive"
												disabled={busy}
												onClick={() =>
													remove.mutate({
														resourceId: resource.id,
														expectedUpdatedAt: resource.updatedAt,
													})
												}
											>
												Remove
											</Button>
											<Button
												size="sm"
												variant="ghost"
												onClick={() => setEditing(null)}
											>
												Keep
											</Button>
										</>
									) : null}
									{resource && !action ? (
										<>
											<Button
												size="sm"
												variant="ghost"
												aria-label={`Rename ${row.label}`}
												disabled={busy}
												onClick={() => start(row, "rename")}
											>
												Rename
											</Button>
											<Button
												size="sm"
												variant="ghost"
												aria-label={`Remove ${row.label}`}
												disabled={busy}
												onClick={() => start(row, "remove")}
											>
												Remove
											</Button>
										</>
									) : null}
								</div>
							</WorkspaceListRow>
						);
					})}
				</Collection>
			) : null}
			{rename.isError || remove.isError ? (
				<Alert
					variant="destructive"
					description={
						rename.isError
							? "The connection could not be renamed. It may have changed since you opened this page. Try again."
							: "The connection could not be removed. It may have changed since you opened this page. Try again."
					}
				/>
			) : null}
			{capabilities.length > 0 ? (
				<Text as="p" role="label" tone="secondary" className="m-0">
					It also calls these Tedix tools:{" "}
					{capabilities.map((capability, index) => (
						<span key={capability}>
							{index > 0 ? ", " : null}
							<code>{capability}</code>
						</span>
					))}
					.
				</Text>
			) : null}
		</section>
	);
}

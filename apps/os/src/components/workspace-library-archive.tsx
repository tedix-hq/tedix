import { germanCopy } from "@/shared/os-copy-de";
import { Archive, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { useRef, useState } from "react";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { DataTable } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { archivedWorkspacesQueryOptions } from "@/lib/query-options/workspaces";
import { formatDateTime } from "@/lib/time";
import { useWorkspaceMenuPermissions } from "@/lib/use-workspace-menu-permissions";
import { ListSkeleton } from "./list-skeleton";
import { ListEmpty } from "./list-state";
import { WorkspaceDeleteDialog } from "./workspace-delete-dialog";
import { WorkspaceAccess, WorkspaceIdentity } from "./workspace-library-cells";
import { WorkspaceListRow } from "./workspace-list-row";

export function ArchivedWorkspaces({
	restoredAt,
	onRestored,
}: {
	restoredAt: ReadonlyMap<string, string>;
	onRestored: (id: string, updatedAt: string) => void;
}) {
	const queryClient = useQueryClient();
	const archived = useQuery(archivedWorkspacesQueryOptions());
	const { canBuild, canAdminister } = useWorkspaceMenuPermissions();
	const [restoreRefreshFailed, setRestoreRefreshFailed] = useState(false);
	const restoreInFlight = useRef(false);
	const [deleting, setDeleting] = useState<OsWorkspace | null>(null);
	const [deletedName, setDeletedName] = useState<string | null>(null);
	const restore = useMutation({
		...osQuery.osWorkspaces.workspaces.restore.mutationOptions(),
		onSettled: () => {
			restoreInFlight.current = false;
		},
		onSuccess: async ({ workspace }, variables) => {
			onRestored(variables.workspaceId, workspace.updatedAt);
			try {
				queryClient.setQueryData(
					archivedWorkspacesQueryOptions().queryKey,
					(previous) =>
						previous
							? {
									...previous,
									items: previous.items.filter(
										(workspace) => workspace.id !== variables.workspaceId,
									),
								}
							: previous,
				);
				await queryClient.invalidateQueries(
					{ queryKey: osQueryKeys.workspaces() },
					{ throwOnError: true },
				);
				setRestoreRefreshFailed(false);
			} catch {
				setRestoreRefreshFailed(true);
			}
		},
	});
	const retryArchive = async () => {
		const result = await archived.refetch();
		if (result.isSuccess) setRestoreRefreshFailed(false);
	};

	const visibleArchived =
		archived.data?.items.filter((workspace) => {
			const confirmedRestore = restoredAt.get(workspace.id);
			return (
				!confirmedRestore ||
				Date.parse(workspace.updatedAt) > Date.parse(confirmedRestore)
			);
		}) ?? [];
	if (archived.isPending)
		return (
			<div
				role="status"
				aria-busy="true"
				aria-label="Loading archived workspaces"
			>
				<ListSkeleton rows={4} />
			</div>
		);

	// The workspace list already excludes other people's private workspaces, so
	// a private one listed here is the viewer's own.
	const canDelete = (workspace: OsWorkspace) =>
		canAdminister || (canBuild && workspace.visibility === "private");
	const archiveActions = (workspace: OsWorkspace) =>
		canBuild || canAdminister ? (
			<>
				{canBuild ? (
					<DropdownMenuItem
						disabled={
							restore.isPending || restoreRefreshFailed || archived.isError
						}
						onClick={() => {
							if (restoreInFlight.current) return;
							restoreInFlight.current = true;
							restore.mutate({ workspaceId: workspace.id });
						}}
					>
						{restore.isPending &&
						restore.variables?.workspaceId === workspace.id
							? "Restoring…"
							: "Restore"}
					</DropdownMenuItem>
				) : null}
				{canDelete(workspace) ? (
					<DropdownMenuItem
						variant="danger"
						disabled={
							(restore.isPending &&
								restore.variables?.workspaceId === workspace.id) ||
							archived.isError
						}
						onClick={() => setDeleting(workspace)}
					>
						<Trash size={14} aria-hidden="true" />
						Delete permanently
					</DropdownMenuItem>
				) : null}
			</>
		) : null;

	return (
		<div className="grid gap-4">
			{archived.isError || restoreRefreshFailed ? (
				<LoadError
					title={
						<>
							{restoreRefreshFailed
								? "Workspace restored; some workspace lists could not refresh"
								: archived.data
									? "Archived workspaces could not refresh"
									: "Archived workspaces are unavailable"}
						</>
					}
					error={archived.error}
					onRetry={() => void retryArchive()}
					retrying={archived.isFetching}
					help={
						archived.data ? "Showing previously loaded workspaces." : undefined
					}
				/>
			) : null}
			{deletedName ? (
				<Text role="body" tone="secondary" aria-live="polite">
					{deletedName} was deleted permanently.
				</Text>
			) : null}
			{restore.isSuccess && !restoreRefreshFailed ? (
				<Text role="body" tone="secondary">
					Workspace restored.
				</Text>
			) : null}
			{archived.isSuccess &&
			!restoreRefreshFailed &&
			archived.data.items.length === 0 ? (
				<ListEmpty
					icon={<Archive size={20} />}
					title={
						archived.data.truncated
							? "No archived workspaces in this loaded page"
							: "No archived workspaces"
					}
					description={
						archived.data.truncated
							? "More archived workspaces may exist beyond this page."
							: "To archive a workspace, open its actions menu in Active and choose Archive."
					}
				/>
			) : null}
			{restore.isError ? (
				<Alert variant="destructive">
					<AlertTitle>Could not restore the workspace</AlertTitle>
					<AlertDescription>
						{errorMessage(
							restore.error,
							"The workspace could not be restored. Try again.",
						)}
					</AlertDescription>
				</Alert>
			) : null}
			{restoredAt.size > 0 && visibleArchived.length === 0 ? (
				<Text role="body" tone="secondary">
					Restored workspaces are no longer in this archive list.
				</Text>
			) : null}
			{visibleArchived.length > 0 ? (
				<DataTable
					data={visibleArchived}
					columns={[
						{
							header: "Workspace",
							cellClassName: "whitespace-normal",
							accessor: (workspace) => (
								<div className="flex min-w-0 items-center gap-3">
									<WorkspaceIdentity workspace={workspace} />
								</div>
							),
						},
						{
							header: "Access",
							accessor: (workspace) => (
								<WorkspaceAccess workspace={workspace} />
							),
							cellClassName: "w-32",
						},
						{
							header: "Archived on",
							accessor: archivedDate,
							cellClassName: "w-40",
						},
					]}
					rowKey="id"
					scrollLabel="Archived workspaces"
					rowActions={archiveActions}
					rowActionsLabel={workspaceActionsLabel}
					collectionItem={(workspace) => {
						const actions = archiveActions(workspace);
						return (
							<WorkspaceListRow>
								<WorkspaceIdentity
									workspace={workspace}
									description={`Archived ${archivedDate(workspace)}`}
								/>
								{actions ? (
									<RowActionsMenu label={workspaceActionsLabel(workspace)}>
										{actions}
									</RowActionsMenu>
								) : null}
							</WorkspaceListRow>
						);
					}}
				/>
			) : null}
			{deleting && canDelete(deleting) ? (
				<WorkspaceDeleteDialog
					key={deleting.id}
					workspace={deleting}
					open
					onOpenChange={(open) => {
						if (!open) setDeleting(null);
					}}
					onDeleted={() => setDeletedName(deleting.name)}
				/>
			) : null}
			{archived.data?.truncated ? (
				<Text role="body" tone="secondary" className="m-0">
					{visibleArchived.length > 0 ? (
						<>Showing the first {visibleArchived.length} archived workspaces.</>
					) : (
						"Archive results are limited to the loaded page. Refresh to check for more."
					)}
				</Text>
			) : null}
		</div>
	);
}

function archivedDate(workspace: OsWorkspace) {
	return formatDateTime(new Date(workspace.updatedAt), { dateStyle: "medium" });
}

function workspaceActionsLabel(workspace: OsWorkspace) {
	return germanCopy(
		`Actions for ${workspace.name}`,
		`Aktionen für ${workspace.name}`,
	);
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Text } from "@/components/kumo/text";
import { WorkspaceEffectList } from "@/components/workspace-delete-dialog";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { OS_COPY } from "@/shared/os-copy";

/** Asks before archiving a workspace and says what stops and what is kept. */
export function WorkspaceArchiveDialog({
	workspace,
	canDelete,
	open,
	onOpenChange,
	onArchived,
}: {
	workspace: Pick<OsWorkspace, "id" | "name">;
	canDelete: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onArchived: () => void;
}) {
	const queryClient = useQueryClient();
	const archive = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.workspaces.archive({ workspaceId: workspace.id }),
		onSuccess: async () => {
			// Every input variant of `workspaces.list` — Canvas' own list, the
			// workspace library, the sidebar, and the command palette's shorter
			// slice — in one partial key. A hand-written literal could never
			// reach any of them.
			await queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspaces(),
			});
			onOpenChange(false);
			onArchived();
		},
	});
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			title={`Archive ${workspace.name}?`}
			description="Archiving keeps the workspace. You can restore it from Workspaces → Archived until it’s permanently deleted."
			confirmLabel="Archive workspace"
			pendingLabel="Archiving…"
			destructive
			isPending={archive.isPending}
			error={
				archive.isError
					? errorMessage(archive.error, "The workspace could not be saved.")
					: undefined
			}
			onConfirm={() => archive.mutate()}
		>
			<div className="grid gap-3">
				<WorkspaceEffectList
					heading="What stops"
					items={OS_COPY.workspaceLifecycle.archiveStops}
				/>
				<WorkspaceEffectList
					heading="What's kept"
					items={OS_COPY.workspaceLifecycle.archiveKeeps}
				/>
				<Text role="body" tone="secondary" className="m-0">
					{canDelete
						? "Just a test workspace? After archiving, choose Delete permanently under Workspaces → Archived."
						: "Only organization admins can delete workspaces for good."}
				</Text>
			</div>
		</ConfirmDialog>
	);
}

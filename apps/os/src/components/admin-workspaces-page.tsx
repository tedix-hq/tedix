import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Label } from "@/components/kumo/label";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { AdminWorkspacesTable } from "./admin-workspaces-table";
import { inspectedWorkspaceName } from "./inspected-workspace-name";

/** Settings → Inspect workspaces: every workspace, and a recorded way in. */
export function AdminWorkspacesPage() {
	const navigate = useNavigate();
	const workspaces = useQuery(
		osQuery.osWorkspaces.inspections.workspaces.queryOptions({ input: {} }),
	);
	const [chosen, setChosen] = useState<{ id: string; name: string } | null>(
		null,
	);
	const [reason, setReason] = useState("");
	const start = useMutation({
		mutationFn: (workspaceId: string) =>
			osApi.osWorkspaces.inspections.start({
				workspaceId,
				...(reason.trim() ? { reason: reason.trim() } : {}),
			}),
		onSuccess: (started) =>
			void navigate({
				to: "/admin/workspaces/$workspaceId",
				params: { workspaceId: started.workspaceId },
			}),
	});
	return (
		<PageShell
			title="Inspect workspaces"
			description="Open any workspace in your organization read-only, including private ones. Each visit is recorded in the activity log and shown to the workspace’s members."
		>
			<ListLayout>
				{workspaces.isError ? (
					<LoadError
						title="Workspaces could not be loaded"
						error={workspaces.error}
						onRetry={() => void workspaces.refetch()}
						retrying={workspaces.isFetching}
					/>
				) : (
					<AdminWorkspacesTable
						workspaces={workspaces.data?.items ?? []}
						isLoading={workspaces.isPending}
						onInspect={(workspace) => {
							setReason("");
							start.reset();
							setChosen({
								id: workspace.id,
								name: inspectedWorkspaceName(workspace),
							});
						}}
					/>
				)}
			</ListLayout>
			<ConfirmDialog
				open={chosen !== null}
				onOpenChange={(open) => {
					if (!open) setChosen(null);
				}}
				title={`Inspect ${chosen ? chosen.name : "workspace"}?`}
				description="You will see this workspace read-only for one hour. Your visit is recorded in the activity log, and its members see that an organization admin inspected it."
				confirmLabel="Start inspection"
				pendingLabel="Starting…"
				isPending={start.isPending}
				error={start.error}
				onConfirm={() => {
					if (chosen) start.mutate(chosen.id);
				}}
			>
				<Label className="grid gap-2 type-tedix-label">
					Reason (optional, kept in the activity log)
					<Textarea
						aria-label="Reason"
						value={reason}
						maxLength={500}
						onChange={(event) => setReason(event.target.value)}
					/>
				</Label>
			</ConfirmDialog>
		</PageShell>
	);
}

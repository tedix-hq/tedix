import { Eye } from "@phosphor-icons/react";
import type { OsInspectableWorkspace } from "@tedix/api-contract/schemas/os-workspace-inspections";
import { DataTable } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { inspectedWorkspaceName } from "./inspected-workspace-name";

function workspaceAccess(workspace: OsInspectableWorkspace) {
	return workspace.visibility === "private"
		? `Private${workspace.ownerName ? ` · ${sanitizeUntrustedText(workspace.ownerName)}` : ""}`
		: "Open to the organization";
}

function actionsLabel(workspace: OsInspectableWorkspace) {
	return `Actions for ${inspectedWorkspaceName(workspace)}`;
}

export function AdminWorkspacesTable({
	workspaces,
	isLoading,
	onInspect,
}: {
	workspaces: OsInspectableWorkspace[];
	isLoading: boolean;
	onInspect: (workspace: OsInspectableWorkspace) => void;
}) {
	const inspectAction = (workspace: OsInspectableWorkspace) => (
		<DropdownMenuItem icon={<Eye />} onClick={() => onInspect(workspace)}>
			Inspect
		</DropdownMenuItem>
	);
	return (
		<DataTable
			data={workspaces}
			rowKey="id"
			scrollLabel="Workspaces"
			isLoading={isLoading}
			emptyTitle="No workspaces yet"
			emptyMessage="Create a workspace from Workspaces, then come back to inspect it."
			columns={[
				{
					header: "Workspace",
					accessor: (workspace) => (
						<Text as="span" role="body" className="wrap-anywhere">
							{inspectedWorkspaceName(workspace)}
						</Text>
					),
				},
				{
					header: "Access",
					accessor: (workspace) => (
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="wrap-anywhere"
						>
							{workspaceAccess(workspace)}
						</Text>
					),
				},
			]}
			rowActions={inspectAction}
			rowActionsLabel={actionsLabel}
			collectionItem={(workspace) => (
				<li className="flex min-w-0 items-center gap-3 px-4 py-3">
					<div className="grid min-w-0 flex-1 gap-0.5 wrap-anywhere">
						<Text role="body">{inspectedWorkspaceName(workspace)}</Text>
						<Text role="label" tone="secondary">
							{workspaceAccess(workspace)}
						</Text>
					</div>
					<RowActionsMenu label={actionsLabel(workspace)}>
						{inspectAction(workspace)}
					</RowActionsMenu>
				</li>
			)}
		/>
	);
}

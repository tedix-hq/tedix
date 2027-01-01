import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	WorkspaceDriveBrowser,
	isBrowsableDriveResource,
} from "./workspace-drive-browser";
import { WorkspacePersonalAccess } from "./workspace-personal-access";
import { WorkspaceStandingAccess } from "./workspace-standing-access";
import { useMutation, type UseQueryResult } from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadingArea } from "@/components/loading-area";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { LoadError, Alert } from "@/components/kumo/alert";
import { Empty } from "@/components/kumo/empty";
import { Collection } from "@/components/kumo/page";
import { WorkspaceListRow } from "./workspace-list-row";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { StoredAccount } from "@/lib/stored-accounts";
import { RepositoryResourceRow } from "./repository-resource-row";
import {
	availabilityLabel,
	readableResourceLabel,
} from "./workspace-resource-labels";

export function ResourceList({
	workspaceId,
	query,
	resources,
	providers,
	connections,
	refresh,
	openRepositoryAction,
}: {
	workspaceId: string;
	query: UseQueryResult<{ items: OsWorkspaceResource[] }>;
	resources: OsWorkspaceResource[];
	providers?: Pick<StoredAccount, "appId" | "providerName">[];
	connections: StoredAccount[];
	refresh: () => Promise<void>;
	openRepositoryAction: (resource: OsWorkspaceResource) => void;
}) {
	const [removeTarget, setRemoveTarget] = useState<OsWorkspaceResource | null>(
		null,
	);
	const [removeOpen, setRemoveOpen] = useState(false);
	const [driveResource, setDriveResource] =
		useState<OsWorkspaceResource | null>(null);
	const [driveOpen, setDriveOpen] = useState(false);
	const remove = useMutation({
		mutationFn: (input: { resourceId: string; expectedUpdatedAt: string }) =>
			osApi.osWorkspaces.resources.remove({ workspaceId, ...input }),
		onSuccess: async () => {
			await refresh();
			setRemoveOpen(false);
		},
	});
	const rebind = useMutation({
		mutationFn: (input: {
			resourceId: string;
			expectedUpdatedAt: string;
			connectionScope: "tenant" | "user";
			connectionInstanceId?: string;
		}) =>
			osApi.osWorkspaces.resources.rebind({
				workspaceId,
				...input,
				requireAvailableConnection: true,
			}),
		onSuccess: refresh,
	});
	return (
		<>
			{query.isPending ? (
				<LoadingArea className="h-24" label="Loading resources" />
			) : null}
			{query.isError ? (
				<LoadError
					error={query.error}
					onRetry={() => {
						void query.refetch();
					}}
					retrying={query.isFetching}
					title="Workspace resources could not be loaded"
				/>
			) : null}
			{query.data && resources.length === 0 ? (
				<Empty
					appearance="inline"
					title="No attached resources"
					description="Attach a document, spreadsheet, repository, or account to get started."
				/>
			) : null}
			{resources.length > 0 ? (
				<Collection aria-label="Attached resources">
					{resources.map((resource) => (
						<WorkspaceListRow
							key={resource.id}
							className="flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between"
						>
							<div className="min-w-0 flex-1">
								<Text as="p" role="body" className="m-0 truncate">
									{resource.name}
								</Text>
								<Text
									as="p"
									role="label"
									tone="secondary"
									className="m-0 truncate"
								>
									{providers?.find(
										(connection) => connection.appId === resource.providerId,
									)?.providerName ??
										readableResourceLabel(resource.providerId)}{" "}
									· {readableResourceLabel(resource.resourceType)} ·{" "}
									{resource.connectionScope === "tenant"
										? "Shared account"
										: "Your account"}
									{resource.providerId === "google-drive"
										? ` · ${resource.providerAccess?.canWrite ? "Read and write" : "Read-only"}`
										: ""}
								</Text>
								<Collapsible className="mt-1 text-kumo-subtle type-tedix-control">
									<CollapsibleDefaultTrigger className="group/disclosure">
										Technical details
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent keepMounted>
										<dl className="mt-2 grid gap-1 break-all">
											<dt>App identifier</dt>
											<dd className="m-0">{resource.providerId}</dd>
											<dt>Resource type</dt>
											<dd className="m-0">{resource.resourceType}</dd>
											<dt>Resource ID</dt>
											<dd className="m-0">{resource.providerResourceId}</dd>
										</dl>
									</CollapsibleDefaultContent>
								</Collapsible>
								{resource.availability?.status !== "available" &&
								resource.availability?.reason ? (
									<Text
										as="p"
										role="label"
										tone="error"
										className="mt-1 mb-0 leading-relaxed"
									>
										{resource.availability.reason}
									</Text>
								) : null}
								{resource.connectionScope === "user" &&
								resource.personalOwnerUserId ? (
									<WorkspacePersonalAccess
										workspaceId={workspaceId}
										resource={resource}
									/>
								) : null}
								{resource.connectionScope === "tenant" &&
									resource.resourceType === "account" &&
									resource.providerAccess?.canWrite !== false && (
										<WorkspaceStandingAccess
											workspaceId={workspaceId}
											resourceId={resource.id}
										/>
									)}
							</div>
							<div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
								<Badge
									variant={
										resource.availability?.status === "available"
											? "secondary"
											: resource.availability
												? "error"
												: "outline"
									}
									title={
										resource.availability?.status === "available"
											? "App connected; access to this resource is checked when it is used."
											: (resource.availability?.reason ?? undefined)
									}
								>
									{availabilityLabel(resource.availability?.status)}
								</Badge>
								<RepositoryResourceRow
									resource={resource}
									openRepositoryAction={openRepositoryAction}
								/>
								{isBrowsableDriveResource(resource) ? (
									<Button
										size="sm"
										variant="secondary"
										disabled={resource.availability?.status !== "available"}
										onClick={() => {
											setDriveResource(resource);
											setDriveOpen(true);
										}}
									>
										{resource.resourceType === "folder"
											? "Browse files"
											: "Preview file"}
									</Button>
								) : null}
								{connections
									.filter(
										(connection) =>
											connection.appId === resource.providerId &&
											connection.tokenScope !== resource.connectionScope,
									)
									.map((connection) => (
										<Button
											key={`${connection.tokenScope}:${connection.connectionInstanceId ?? ""}`}
											size="sm"
											variant="outline"
											disabled={
												rebind.isPending ||
												(connection.tokenScope === "user" &&
													!connection.connectionInstanceId)
											}
											onClick={() =>
												rebind.mutate({
													resourceId: resource.id,
													expectedUpdatedAt: resource.updatedAt,
													connectionScope: connection.tokenScope,
													connectionInstanceId: connection.connectionInstanceId,
												})
											}
										>
											Use{" "}
											{connection.tokenScope === "tenant" ? "shared" : "your"}{" "}
											connection
											{connection.instanceLabel
												? ` · ${connection.instanceLabel}`
												: ""}
										</Button>
									))}
								<Button
									size="sm"
									variant="ghost"
									disabled={remove.isPending}
									onClick={() => {
										remove.reset();
										setRemoveTarget(resource);
										setRemoveOpen(true);
									}}
								>
									Remove
								</Button>
							</div>
						</WorkspaceListRow>
					))}
				</Collection>
			) : null}
			<ConfirmDialog
				open={removeOpen && removeTarget?.workspaceId === workspaceId}
				onOpenChange={setRemoveOpen}
				title={`Remove “${removeTarget?.name}”?`}
				description="This detaches the resource from this workspace. It stays in the connected app."
				confirmLabel="Remove resource"
				pendingLabel="Removing…"
				destructive
				isPending={remove.isPending}
				error={
					remove.isError
						? errorMessage(remove.error, "The resource could not be removed.")
						: undefined
				}
				onConfirm={() => {
					if (!removeTarget) return;
					remove.mutate({
						resourceId: removeTarget.id,
						expectedUpdatedAt: removeTarget.updatedAt,
					});
				}}
			/>
			{rebind.isError ? (
				<Alert
					variant="destructive"
					description="The resource connection could not be changed. Refresh and check the connected account."
				/>
			) : null}
			{driveResource ? (
				<WorkspaceDriveBrowser
					key={driveResource.id}
					workspaceId={workspaceId}
					resource={driveResource}
					open={driveOpen}
					onOpenChange={setDriveOpen}
				/>
			) : null}
		</>
	);
}

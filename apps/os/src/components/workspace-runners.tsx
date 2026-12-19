import { useState } from "react";
import { errorMessage } from "../lib/orpc-error";
import { LinkBreak, PlugsConnected, Robot } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	WORKSPACE_CONNECTION_RESOURCE,
	WORKSPACE_TEDI_RESOURCE,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";

function isRunner(resource: OsWorkspaceResource) {
	return (
		resource.providerId === "tedix" &&
		(resource.resourceType === WORKSPACE_TEDI_RESOURCE.resourceType ||
			resource.resourceType === WORKSPACE_CONNECTION_RESOURCE.resourceType)
	);
}

/**
 * "Tedis and connections" in a workspace's Resources: the tedis that run its
 * linked skills and the connections those skills use, linked with the skills.
 * Unlinking removes only the reference; the tedi or connection is unchanged.
 * Hidden when the workspace has none.
 */
export function WorkspaceRunners({ workspaceId }: { workspaceId: string }) {
	const query = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const rows = (query.data?.items ?? []).filter(isRunner);
	if (!query.isError && rows.length === 0) return null;
	const tedis = rows.filter(
		(row) => row.resourceType === WORKSPACE_TEDI_RESOURCE.resourceType,
	);
	const connections = rows.filter(
		(row) => row.resourceType === WORKSPACE_CONNECTION_RESOURCE.resourceType,
	);
	return (
		<section
			aria-label="Tedis and connections"
			className="canvas-resource-section canvas-resource-runners"
		>
			<SectionEyebrow
				title="Tedis and connections"
				count={query.data ? rows.length : undefined}
				variant="console"
			/>
			<Text as="p" role="label" tone="secondary" className="m-0">
				Who runs this workspace's skills, and the connections they use.
			</Text>
			{query.isError && (
				<LoadError
					title="Tedis and connections could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}
			{rows.length > 0 && (
				<ul className="m-0 grid list-none gap-0.5 p-0">
					{[...tedis, ...connections].map((row) => (
						<li key={row.id} className="min-w-0">
							<RunnerRow resource={row} workspaceId={workspaceId} />
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function RunnerRow({
	resource,
	workspaceId,
}: {
	resource: OsWorkspaceResource;
	workspaceId: string;
}) {
	const queryClient = useQueryClient();
	const [confirmOpen, setConfirmOpen] = useState(false);
	const isTedi = resource.resourceType === WORKSPACE_TEDI_RESOURCE.resourceType;
	const Icon = isTedi ? Robot : PlugsConnected;
	const unlink = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.resources.remove({
				workspaceId,
				resourceId: resource.id,
				expectedUpdatedAt: resource.updatedAt,
			}),
		onSuccess: () => {
			setConfirmOpen(false);
			return queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			});
		},
	});
	return (
		<div
			className="flex min-w-0 items-center gap-3 py-2"
			data-workspace-runner={resource.resourceType}
		>
			<Icon aria-hidden size={18} className="shrink-0 text-kumo-subtle" />
			<div className="grid min-w-0 flex-1 gap-0.5">
				<Text as="p" role="body" className="m-0 truncate">
					{resource.name}
				</Text>
				<Text as="p" role="label" tone="secondary" className="m-0 truncate">
					{isTedi ? "Tedi" : `Connection · ${resource.providerResourceId}`}
				</Text>
				{unlink.isError && (
					<Text as="p" role="label" tone="error" className="m-0">
						{errorMessage(
							unlink.error,
							"The runner could not be unlinked. Try again.",
						)}
					</Text>
				)}
			</div>
			<Button
				size="xs"
				variant="ghost"
				icon={<LinkBreak aria-hidden size={14} />}
				aria-label={`Unlink ${resource.name} from this workspace`}
				disabled={unlink.isPending}
				onClick={() => {
					unlink.reset();
					setConfirmOpen(true);
				}}
			>
				Unlink
			</Button>
			<ConfirmDialog
				open={confirmOpen}
				onOpenChange={setConfirmOpen}
				title={`Unlink “${resource.name}”?`}
				description={`This removes ${resource.name} from this workspace. The ${isTedi ? "tedi" : "connection"} itself is unchanged.`}
				confirmLabel="Unlink"
				pendingLabel="Unlinking…"
				destructive
				isPending={unlink.isPending}
				error={unlink.isError ? unlink.error : undefined}
				onConfirm={() => unlink.mutate()}
			/>
		</div>
	);
}

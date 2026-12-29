import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { toast } from "@/components/kumo/toast";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { Button } from "@/components/kumo/button";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Collection } from "@/components/kumo/page";
import { WorkspaceListRow } from "@/components/workspace-list-row";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { useWorkspaceMenuPermissions } from "@/lib/use-workspace-menu-permissions";

type ArchivedApp = {
	id: string;
	name: string;
};
type Workspace = { id: string; name: string; status?: string };
type ExtraPage = { items: ArchivedApp[]; nextOffset: number; more: boolean };

const PAGE_SIZE = 200;

/** Dependents a delete refusal names, so the person can confirm them. */
function refusedDependents(error: unknown): { key: string; label: string }[] {
	const data = (error as { data?: { dependents?: unknown } } | null)?.data;
	return Array.isArray(data?.dependents)
		? (data.dependents as { key: string; label: string }[])
		: [];
}

export function ArchivedApps() {
	const queryClient = useQueryClient();
	const { canBuild, canAdminister } = useWorkspaceMenuPermissions();
	const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
	const [extra, setExtra] = useState<Record<string, ExtraPage>>({});
	const [loadingMore, setLoadingMore] = useState(false);
	const [deleting, setDeleting] = useState<{
		app: ArchivedApp;
		workspace: Workspace;
	} | null>(null);
	const workspaces = useQuery(
		osQuery.osWorkspaces.workspaces.list.queryOptions({
			input: { limit: 200 },
		}),
	);
	const lists = useQueries({
		queries: (workspaces.data?.items ?? []).map((workspace) =>
			osQuery.osWorkspaces.gadgets.list.queryOptions({
				input: { workspaceId: workspace.id, status: "archived", limit: 200 },
			}),
		),
	});
	const restore = useMutation({
		...osQuery.osWorkspaces.gadgets.restore.mutationOptions(),
		onError: (error) =>
			toast.error("Could not restore app", {
				description: fileActionRefusal(error, "restore this app"),
			}),
		onSuccess: async ({ gadget }, input) => {
			toast.success(`Restored ${gadget.name}`);
			queryClient.setQueryData(
				osQuery.osWorkspaces.gadgets.list.queryOptions({
					input: {
						workspaceId: input.workspaceId,
						status: "archived",
						limit: 200,
					},
				}).queryKey,
				(previous) =>
					previous
						? {
								...previous,
								items: previous.items.filter(
									(app) => app.id !== input.gadgetId,
								),
							}
						: previous,
			);
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
		},
	});
	const remove = useMutation({
		...osQuery.osWorkspaces.gadgets.delete.mutationOptions(),
		onError: (error) => {
			// A refusal that names dependents is shown in the dialog to confirm.
			if (refusedDependents(error).length > 0) return;
			setDeleting(null);
			toast.error("Could not delete app", {
				description: fileActionRefusal(error, "delete this app"),
			});
		},
		onSuccess: async (_result, input) => {
			toast.success("Deleted app permanently");
			setRemoved((previous) => new Set(previous).add(input.gadgetId));
			setDeleting(null);
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
		},
	});
	const failed = workspaces.isError || lists.some((list) => list.isError);
	const pending = workspaces.isPending || lists.some((list) => list.isPending);
	const items = lists.flatMap((list, index) => {
		const workspace = workspaces.data!.items[index]!;
		const seen = new Set<string>();
		return [...(list.data?.items ?? []), ...(extra[workspace.id]?.items ?? [])]
			.filter((app) => {
				if (removed.has(app.id) || seen.has(app.id)) return false;
				seen.add(app.id);
				return true;
			})
			.map((app) => ({ app, workspace }));
	});
	const moreOffsets = lists.flatMap((list, index) => {
		const workspace = workspaces.data?.items[index];
		if (!workspace) return [];
		const page = extra[workspace.id];
		const more = page ? page.more : list.data?.truncated;
		if (!more) return [];
		const offset =
			page?.nextOffset ?? list.data?.nextOffset ?? list.data?.items.length;
		return offset == null ? [] : [{ workspace, offset }];
	});
	const loadMore = async () => {
		setLoadingMore(true);
		try {
			const pages = await Promise.all(
				moreOffsets.map(async ({ workspace, offset }) => ({
					id: workspace.id,
					offset,
					page: await queryClient.fetchQuery({
						...osQuery.osWorkspaces.gadgets.list.queryOptions({
							input: {
								workspaceId: workspace.id,
								status: "archived",
								limit: PAGE_SIZE,
								offset,
							},
						}),
						staleTime: 0,
					}),
				})),
			);
			setExtra((previous) => {
				const next = { ...previous };
				for (const { id, offset, page } of pages) {
					next[id] = {
						items: [...(previous[id]?.items ?? []), ...page.items],
						nextOffset: page.nextOffset ?? offset + page.items.length,
						more: page.truncated,
					};
				}
				return next;
			});
		} catch (error) {
			toast.error("Could not load more archived apps", {
				description: fileActionRefusal(error, "load more archived apps"),
			});
		} finally {
			setLoadingMore(false);
		}
	};
	const dependents = refusedDependents(remove.error);
	return (
		<section aria-label="Archived apps" className="space-y-3">
			<Text role="section" as="h2">
				Archived apps
			</Text>
			{pending ? <ListSkeleton rows={2} /> : null}
			{failed ? (
				<LoadError
					title="Archived apps could not load"
					onRetry={() => {
						void workspaces.refetch();
						for (const list of lists) void list.refetch();
					}}
				/>
			) : null}
			{!pending && !failed && items.length === 0 ? (
				<Text tone="secondary">No archived apps in the loaded workspaces.</Text>
			) : null}
			{items.length > 0 ? (
				<Collection className="border-kumo-hairline">
					{items.map(({ app, workspace }) => (
						<WorkspaceListRow key={app.id}>
							<div className="grid min-w-0 flex-1 gap-0.5 wrap-anywhere">
								<Text role="body">{app.name}</Text>
								<Text role="label" tone="secondary">
									{workspace.name}
									{workspace.status === "archived"
										? " · Archived workspace"
										: ""}
								</Text>
							</div>
							{canBuild || canAdminister ? (
								<RowActionsMenu label={`Actions for ${app.name}`}>
									{canBuild ? (
										<DropdownMenuItem
											disabled={restore.isPending || failed}
											onClick={() =>
												restore.mutate({
													workspaceId: workspace.id,
													gadgetId: app.id,
												})
											}
										>
											Restore
										</DropdownMenuItem>
									) : null}
									{canAdminister ? (
										<DropdownMenuItem
											variant="danger"
											disabled={remove.isPending || failed}
											onClick={() => {
												remove.reset();
												setDeleting({ app, workspace });
											}}
										>
											Delete permanently
										</DropdownMenuItem>
									) : null}
								</RowActionsMenu>
							) : null}
						</WorkspaceListRow>
					))}
				</Collection>
			) : null}
			{workspaces.data?.truncated ? (
				<Text tone="secondary">
					More workspaces may exist beyond this loaded page.
				</Text>
			) : null}
			{moreOffsets.length > 0 ? (
				<Button
					variant="secondary"
					loading={loadingMore}
					disabled={loadingMore}
					onClick={() => void loadMore()}
				>
					Load more
				</Button>
			) : null}
			<ConfirmDialog
				open={canAdminister && deleting !== null}
				onOpenChange={(open) => {
					if (!open) {
						remove.reset();
						setDeleting(null);
					}
				}}
				title={`Delete ${deleting?.app.name ?? "app"} permanently?`}
				description={
					dependents.length > 0
						? `This app is still in use: ${dependents.map((d) => d.label).join("; ")}. Deleting it will stop these uses. This cannot be undone.`
						: "This permanently deletes the archived app and its revisions. This cannot be undone."
				}
				confirmLabel={
					dependents.length > 0 ? "Delete anyway" : "Delete permanently"
				}
				pendingLabel="Deleting…"
				destructive
				isPending={remove.isPending}
				onConfirm={() =>
					deleting &&
					remove.mutate({
						workspaceId: deleting.workspace.id,
						gadgetId: deleting.app.id,
						...(dependents.length > 0
							? { acknowledgeDependents: dependents.map((d) => d.key) }
							: {}),
					})
				}
			/>
		</section>
	);
}

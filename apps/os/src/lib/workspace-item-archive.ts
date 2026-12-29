import {
	useMutation,
	useQueryClient,
	type QueryClient,
} from "@tanstack/react-query";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import {
	canvasDocKey,
	canvasDocsFromSearch,
	canvasDocsSearchValue,
} from "@/lib/canvas-search";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import {
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";

export type WorkspaceArchiveTarget = { title: string } & (
	| { outputId: string; workspaceId: string | null; gadgetId?: string }
	| { gadgetId: string; workspaceId: string; outputId?: undefined }
);

export const WORKSPACE_ITEM_ARCHIVED = "tedix:workspace-item-archived";

export function refreshWorkspaceItems(queryClient: QueryClient) {
	return Promise.all([
		queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
		queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
		queryClient.invalidateQueries({ queryKey: osQueryKeys.resources() }),
	]);
}

async function reopenItem(
	queryClient: QueryClient,
	item: WorkspaceArchiveTarget,
) {
	const { osRouter } = await import("@/router");
	if (!item.workspaceId) {
		if (item.outputId)
			await osRouter.navigate({
				to: "/outputs/$outputId",
				params: { outputId: item.outputId },
			});
		return;
	}
	const workspaceId = item.workspaceId;
	await Promise.all([
		queryClient.fetchQuery(canvasOutputsQueryOptions(workspaceId)),
		queryClient.fetchQuery(canvasGadgetsQueryOptions(workspaceId)),
		queryClient.fetchQuery(workspaceResourcesQueryOptions(workspaceId)),
	]);
	const doc =
		item.outputId !== undefined
			? { type: "output" as const, id: item.outputId }
			: { type: "gadget" as const, id: item.gadgetId };
	const params = { workspaceId };
	const currentWorkspace = osRouter.matchRoute({
		to: "/workspace/$workspaceId",
		params,
	});
	await osRouter.navigate({
		to: "/workspace/$workspaceId",
		params,
		search: (previous) => ({
			conversation: currentWorkspace ? previous.conversation : undefined,
			workpiece: canvasDocKey(doc),
			workpieces: canvasDocsSearchValue([
				...(currentWorkspace
					? canvasDocsFromSearch(previous.workpieces ?? previous.workpiece)
					: []),
				doc,
			]),
			pane: "workpiece",
		}),
	});
}

async function setArchived(
	item: WorkspaceArchiveTarget,
	action: "archive" | "restore",
) {
	if (item.outputId !== undefined)
		await osApi.osWorkspaces.outputs[action]({ outputId: item.outputId });
	else
		await osApi.osWorkspaces.gadgets[action]({
			workspaceId: item.workspaceId,
			gadgetId: item.gadgetId,
		});
}

function showArchiveToast(
	queryClient: QueryClient,
	items: readonly WorkspaceArchiveTarget[],
	{
		local,
		canRestore,
		failure,
	}: {
		local: boolean;
		canRestore: boolean;
		failure?: { count: number; description: string };
	},
) {
	const single = items.length === 1 && !failure ? items[0] : undefined;
	const subject = single?.title ?? `${items.length} items`;
	let remaining = items;
	let restoring = false;
	let toastId: string;
	const undo = async () => {
		if (restoring || !remaining.length) return;
		restoring = true;
		const results = await Promise.allSettled(
			remaining.map((item) => setArchived(item, "restore")),
		);
		remaining = remaining.filter(
			(_, index) => results[index]?.status === "rejected",
		);
		restoring = false;
		const refusal = results.find((result) => result.status === "rejected");
		if (refusal) {
			toast.error(
				single
					? `Could not restore ${single.title}`
					: `Could not restore ${remaining.length} of ${items.length} items`,
				{
					description: fileActionRefusal(
						refusal.reason,
						"restore the archived items",
					),
				},
			);
		} else {
			toast.dismiss(toastId);
			toast.message(`Restored ${subject}`);
		}
		await refreshWorkspaceItems(queryClient);
		if (single && !refusal)
			await reopenItem(queryClient, single).catch(() =>
				toast.info(`Open ${single.title} from Files`),
			);
	};
	const options = canRestore
		? {
				duration: 10_000,
				description: single?.outputId
					? "You can also restore this file from Files → Archived until it’s permanently deleted."
					: undefined,
				actions: [{ children: "Undo", onClick: () => void undo() }],
			}
		: undefined;
	toastId = failure
		? toast.error(
				`Archived ${items.length} of ${items.length + failure.count} items`,
				{ ...options, description: failure.description },
			)
		: toast.message(
				local ? `Archived ${subject}` : `${subject} was archived`,
				options,
			);
}

// A move or a permission change can also remove an item from the workspace.
export async function reportUnavailableWorkspaceItem(
	queryClient: QueryClient,
	item: WorkspaceArchiveTarget,
	canRestore: boolean,
) {
	const options = { staleTime: 0, retry: false } as const;
	const status = await (
		item.outputId !== undefined
			? queryClient
					.fetchQuery({
						...outputDetailQueryOptions(item.outputId),
						...options,
					})
					.then(({ output }) => output.status)
			: queryClient
					.fetchQuery({
						...canvasGadgetDetailQueryOptions(item.workspaceId, item.gadgetId),
						...options,
					})
					.then(({ gadget }) => gadget.status)
	).catch(() => null);
	if (status === "archived")
		showArchiveToast(queryClient, [item], { local: false, canRestore });
	else toast.info(`${item.title} is no longer available`);
}

export function reportWorkspaceArchive(
	queryClient: QueryClient,
	item: WorkspaceArchiveTarget,
) {
	reportWorkspaceArchives(queryClient, [item]);
}

function reportWorkspaceArchives(
	queryClient: QueryClient,
	items: readonly WorkspaceArchiveTarget[],
	failure?: { count: number; description: string },
) {
	window.dispatchEvent(
		new CustomEvent(WORKSPACE_ITEM_ARCHIVED, { detail: items }),
	);
	showArchiveToast(queryClient, items, {
		local: true,
		canRestore: true,
		failure,
	});
}

export function useArchiveWorkspaceItems(
	onArchived: (items: WorkspaceArchiveTarget[]) => void,
) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (items: WorkspaceArchiveTarget[]) => {
			const results = await Promise.allSettled(
				items.map((item) => setArchived(item, "archive")),
			);
			return results;
		},
		onSuccess: (results, items) => {
			const archived = items.filter(
				(_, index) => results[index]?.status === "fulfilled",
			);
			const refusal = results.find((result) => result.status === "rejected");
			const failure = refusal && {
				count: items.length - archived.length,
				description: fileActionRefusal(
					refusal.reason,
					"archive the selected items",
				),
			};
			if (!archived.length) {
				toast.error(`Could not archive ${items.length} items`, {
					description: failure?.description,
				});
				return;
			}
			reportWorkspaceArchives(queryClient, archived, failure);
			onArchived(archived);
			void refreshWorkspaceItems(queryClient);
		},
	});
}

export function useArchiveWorkspaceItem(
	item: WorkspaceArchiveTarget | null,
	onArchived?: () => void,
) {
	const queryClient = useQueryClient();
	const archive = useMutation({
		mutationFn: (target: WorkspaceArchiveTarget) =>
			setArchived(target, "archive"),
		onError: (error, target) =>
			toast.error(`Could not archive ${target.title}`, {
				description: fileActionRefusal(error, "archive this item"),
			}),
		onSuccess: (_, target) => {
			reportWorkspaceArchive(queryClient, target);
			onArchived?.();
			void refreshWorkspaceItems(queryClient);
		},
	});
	return {
		isPending: archive.isPending,
		run: () => {
			if (item && !archive.isPending) archive.mutate(item);
		},
	};
}

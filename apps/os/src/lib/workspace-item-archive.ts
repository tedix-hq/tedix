import {
	useMutation,
	useQueryClient,
	type QueryClient,
} from "@tanstack/react-query";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import {
	canvasDocKey,
	canvasDocsFromSearch,
	canvasDocsSearchValue,
} from "@/lib/canvas-search";
import {
	canvasGadgetDetailQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	osQueryKeys,
	workspaceResourcesQueryOptions,
} from "@/lib/os-query-options";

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

function showArchiveToast(
	queryClient: QueryClient,
	item: WorkspaceArchiveTarget,
	{ local, canRestore }: { local: boolean; canRestore: boolean },
) {
	let restoring = false;
	let toastId: string;
	const undo = async () => {
		if (restoring) return;
		restoring = true;
		try {
			if (item.outputId !== undefined)
				await osApi.osWorkspaces.outputs.restore({ outputId: item.outputId });
			else
				await osApi.osWorkspaces.gadgets.restore({
					workspaceId: item.workspaceId,
					gadgetId: item.gadgetId,
				});
		} catch {
			restoring = false;
			toast.error(`Could not restore ${item.title}`);
			return;
		}
		toast.dismiss(toastId);
		try {
			await refreshWorkspaceItems(queryClient);
			await reopenItem(queryClient, item);
		} catch {
			toast.info(`Restored ${item.title}. Open it from Files.`);
		}
	};
	const options = canRestore
		? {
				duration: 10_000,
				actions: [{ children: "Undo", onClick: () => void undo() }],
			}
		: undefined;
	toastId = local
		? toast.success(`Archived ${item.title}`, options)
		: toast.info(`${item.title} was archived`, options);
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
		showArchiveToast(queryClient, item, { local: false, canRestore });
	else toast.info(`${item.title} is no longer available`);
}

export function reportWorkspaceArchive(
	queryClient: QueryClient,
	item: WorkspaceArchiveTarget,
) {
	window.dispatchEvent(
		new CustomEvent(WORKSPACE_ITEM_ARCHIVED, { detail: item }),
	);
	showArchiveToast(queryClient, item, { local: true, canRestore: true });
}

export function useArchiveWorkspaceItem(
	item: WorkspaceArchiveTarget,
	onArchived?: () => void,
) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async () => {
			if (item.outputId !== undefined)
				await osApi.osWorkspaces.outputs.archive({ outputId: item.outputId });
			else
				await osApi.osWorkspaces.gadgets.archive({
					workspaceId: item.workspaceId,
					gadgetId: item.gadgetId,
				});
		},
		onSuccess: () => {
			reportWorkspaceArchive(queryClient, item);
			onArchived?.();
			void refreshWorkspaceItems(queryClient);
		},
	});
}

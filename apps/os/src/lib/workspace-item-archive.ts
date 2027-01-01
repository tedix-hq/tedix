import {
	useMutation,
	useQueryClient,
	type QueryClient,
} from "@tanstack/react-query";
import { useArchiveWithConfirmation } from "@/components/output-archive-confirmation";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import {
	applyFileSelection,
	describeFileRefusals,
} from "@/lib/output-batch-action";
import {
	canvasDocKey,
	canvasDocsFromSearch,
	canvasDocsSearchValue,
} from "@/lib/canvas-search";
import {
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import { showUnsavedWords } from "@/lib/unsaved-words-notice";

export type WorkspaceArchiveTarget = { title: string } & (
	| { outputId: string; workspaceId: string | null; gadgetId?: string }
	| { gadgetId: string; workspaceId: string; outputId?: undefined }
);

export const WORKSPACE_ITEM_ARCHIVED = "tedix:workspace-item-archived";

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
	acknowledgeDependents?: string[],
) {
	if (item.outputId !== undefined)
		await osApi.osWorkspaces.outputs[action]({
			outputId: item.outputId,
			...(acknowledgeDependents ? { acknowledgeDependents } : {}),
		});
	else
		await osApi.osWorkspaces.gadgets[action]({
			workspaceId: item.workspaceId,
			gadgetId: item.gadgetId,
		});
}

async function setSelectionArchived(
	items: readonly WorkspaceArchiveTarget[],
	action: "archive" | "restore",
	archiveWithConfirmation?: ReturnType<typeof useArchiveWithConfirmation>,
) {
	const files = items.filter((item) => item.outputId !== undefined);
	const gadgets = items.filter((item) => item.outputId === undefined);
	const label = `${action} the selected items`;
	const [fileResult, gadgetResults] = await Promise.all([
		applyFileSelection(
			files,
			(selection) => osApi.osWorkspaces.outputs[action](selection),
			label,
		),
		Promise.allSettled(gadgets.map((item) => setArchived(item, action))),
	]);
	const applied: WorkspaceArchiveTarget[] = [...fileResult.applied];
	const refusals: { file: WorkspaceArchiveTarget; reason: string }[] = [];
	for (const { file, reason, uses } of fileResult.refusals) {
		if (!uses || !archiveWithConfirmation) {
			refusals.push({ file, reason });
			continue;
		}
		try {
			const result = await archiveWithConfirmation(
				file.title,
				(keys) => setArchived(file, "archive", keys),
				uses,
			);
			if (result !== null) applied.push(file);
		} catch (error) {
			refusals.push({ file, reason: fileActionRefusal(error, label) });
		}
	}
	for (const [index, result] of gadgetResults.entries()) {
		const file = gadgets[index]!;
		if (result.status === "fulfilled") applied.push(file);
		else
			refusals.push({ file, reason: fileActionRefusal(result.reason, label) });
	}
	return { applied, refusals };
}

function showArchiveToast(
	queryClient: QueryClient,
	items: readonly WorkspaceArchiveTarget[],
	{
		local,
		reopen,
		canRestore,
		failure,
	}: {
		local: boolean;
		/** The item was open, so Undo opens it again. */
		reopen: boolean;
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
		const { refusals } = await setSelectionArchived(remaining, "restore");
		remaining = refusals.map(({ file }) => file);
		restoring = false;
		if (refusals.length) {
			toast.error(
				single
					? `Could not restore ${single.title}`
					: `Could not restore ${remaining.length} of ${items.length} items`,
				{
					description: describeFileRefusals(refusals),
				},
			);
		} else {
			toast.dismiss(toastId);
			toast.message(`Restored ${subject}`);
		}
		await refreshWorkspaceItems(queryClient);
		if (reopen && single && !refusals.length)
			await reopenItem(queryClient, single).catch(() =>
				toast.info(`Open ${single.title} from Files`),
			);
	};
	const kept = local ? "" : "Everything written in it is kept. ";
	const appRestore =
		single?.gadgetId && single.outputId === undefined
			? "The app’s saved data is kept. Restore it from Workspaces → Archived."
			: undefined;
	const options = canRestore
		? {
				duration: 10_000,
				description: single?.outputId
					? `${kept}You can also restore ${local ? "this file" : "it"} from Files → Archived until it’s permanently deleted.`
					: appRestore,
				actions: [{ children: "Undo", onClick: () => void undo() }],
			}
		: kept && single?.outputId
			? {
					duration: 10_000,
					description: `${kept}Ask someone who can build in this workspace to restore it.`,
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
	// Asked directly: the lists refresh at this moment, which would cancel a
	// read through the shared cache.
	const status = await (
		item.outputId !== undefined
			? osApi.osWorkspaces.outputs
					.get({ outputId: item.outputId })
					.then(({ output }) =>
						output.status === "active" &&
						output.workspaceId !== item.workspaceId
							? "moved"
							: output.status,
					)
			: osApi.osWorkspaces.gadgets
					.get({ workspaceId: item.workspaceId, gadgetId: item.gadgetId })
					.then(({ gadget }) => gadget.status)
	).catch(() => null);
	if (status === "archived")
		showArchiveToast(queryClient, [item], {
			local: false,
			reopen: true,
			canRestore,
		});
	else
		toast.info(
			status === "moved"
				? `${item.title} was moved to another workspace`
				: `${item.title} is no longer available`,
		);
	if (item.outputId) showUnsavedWords(item.outputId);
}

export function reportWorkspaceArchive(
	queryClient: QueryClient,
	item: WorkspaceArchiveTarget,
) {
	reportWorkspaceArchives(queryClient, [item]);
}

export function reportWorkspaceArchives(
	queryClient: QueryClient,
	items: readonly WorkspaceArchiveTarget[],
	failure?: { count: number; description: string },
) {
	// Read before the event below closes the item's tab.
	const { href } = window.location;
	const reopen = items.some(
		({ outputId, gadgetId }) =>
			(outputId && href.includes(outputId)) ||
			(gadgetId && href.includes(gadgetId)),
	);
	window.dispatchEvent(
		new CustomEvent(WORKSPACE_ITEM_ARCHIVED, { detail: items }),
	);
	showArchiveToast(queryClient, items, {
		local: true,
		reopen,
		canRestore: true,
		failure,
	});
}

export function useArchiveWorkspaceItems(
	onArchived: (items: WorkspaceArchiveTarget[]) => void,
) {
	const queryClient = useQueryClient();
	const archiveWithConfirmation = useArchiveWithConfirmation();
	return useMutation({
		mutationFn: (items: WorkspaceArchiveTarget[]) =>
			setSelectionArchived(items, "archive", archiveWithConfirmation),
		onSuccess: ({ applied: archived, refusals }) => {
			const failure = refusals.length
				? {
						count: refusals.length,
						description: describeFileRefusals(refusals),
					}
				: undefined;
			if (!archived.length) {
				if (failure)
					toast.error(`Could not archive ${failure.count} items`, {
						description: failure.description,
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
	const archiveWithConfirmation = useArchiveWithConfirmation();
	const archive = useMutation({
		mutationFn: (target: WorkspaceArchiveTarget) =>
			target.outputId
				? archiveWithConfirmation(target.title, (keys) =>
						setArchived(target, "archive", keys),
					)
				: setArchived(target, "archive"),
		onError: (error, target) =>
			toast.error(`Could not archive ${target.title}`, {
				description: fileActionRefusal(error, "archive this item"),
			}),
		onSuccess: (result, target) => {
			if (result === null) return;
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

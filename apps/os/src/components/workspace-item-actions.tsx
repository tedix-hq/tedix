import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Input } from "@/components/kumo/input";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import {
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
} from "@/lib/query-options/workspaces";
import { useArchiveWorkspaceItem } from "@/lib/workspace-item-archive";

export const MAX_WORKSPACE_ITEM_NAME = 120;

/** What the menu acts on: a file, or an app that is not a file's editor. */
export interface WorkspaceMenuItem {
	title: string;
	kindLabel: string;
	/** Set for a file; its editor app follows the file. */
	outputId?: string;
	/** Set for a standalone app. */
	gadgetId?: string;
	editorGadgetId?: string;
	/** Files only: set while the file is pinned in its workspace list. */
	pinned?: boolean;
	/** Files only: the folder path the file sits in, or null for the root. */
	folderPath?: string | null;
}

/**
 * Rename optimistically. Remove an archived row once the server accepts the write.
 */
export function useWorkspaceItemActions(
	workspaceId: string,
	item: WorkspaceMenuItem,
	{ announceRename = true } = {},
) {
	const queryClient = useQueryClient();
	const outputsKey = canvasOutputsQueryOptions(workspaceId).queryKey;
	const gadgetsKey = canvasGadgetsQueryOptions(workspaceId).queryKey;
	const key: readonly unknown[] = item.outputId ? outputsKey : gadgetsKey;
	const id = item.outputId ?? item.gadgetId;
	const updateRow = (
		change: (row: Record<string, unknown>) => Record<string, unknown> | null,
	) => {
		queryClient.setQueryData(key, (current: unknown) => {
			const list = current as { items?: Record<string, unknown>[] } | undefined;
			if (!list?.items) return current;
			return {
				...list,
				items: list.items.flatMap((row) => {
					if (row.id !== id) return [row];
					const next = change(row);
					return next ? [next] : [];
				}),
			};
		});
	};
	const rename = useMutation<void, Error, string, () => void>({
		mutationFn: async (name) => {
			if (item.outputId)
				await osApi.osWorkspaces.outputs.rename({
					outputId: item.outputId,
					title: name,
				});
			else
				await osApi.osWorkspaces.gadgets.rename({
					workspaceId,
					gadgetId: item.gadgetId!,
					name,
				});
		},
		onMutate: async (name) => {
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData(key);
			updateRow((row) =>
				item.outputId ? { ...row, title: name } : { ...row, name },
			);
			return () => queryClient.setQueryData(key, previous);
		},
		onError: (error, _name, undo) => {
			undo?.();
			toast.error(`Could not rename ${item.title}`, {
				description: fileActionRefusal(error, "rename this item"),
			});
		},
		onSuccess: (_, name) => {
			if (announceRename) toast.message(`Renamed to “${name}”`);
		},
		onSettled: () => refreshWorkspaceItems(queryClient),
	});
	const archive = useArchiveWorkspaceItem(
		{
			workspaceId,
			title: item.title,
			...(item.outputId
				? { outputId: item.outputId, gadgetId: item.editorGadgetId }
				: { gadgetId: item.gadgetId! }),
		},
		() => updateRow(() => null),
	);
	return { rename, archive };
}

export function WorkspaceItemRenameInput({
	workspaceId,
	item,
	onFinish,
}: {
	workspaceId: string;
	item: WorkspaceMenuItem;
	onFinish: (restoreFocus: boolean) => void;
}) {
	// The inline title already shows the new name. A toast here covers Files → New.
	const { rename } = useWorkspaceItemActions(workspaceId, item, {
		announceRename: false,
	});
	const finished = useRef(false);
	const field = useRef<HTMLInputElement>(null);
	useEffect(() => {
		field.current?.focus();
		field.current?.select();
	}, []);
	const finish = (value: string, restoreFocus: boolean) => {
		if (finished.current) return;
		finished.current = true;
		const name = value.trim();
		if (name && name !== item.title) rename.mutate(name);
		onFinish(restoreFocus);
	};
	return (
		<Input
			aria-label={`Rename ${item.title}`}
			className="min-w-0 flex-1"
			size="sm"
			defaultValue={item.title}
			maxLength={MAX_WORKSPACE_ITEM_NAME}
			ref={field}
			onBlur={(event) => finish(event.currentTarget.value, false)}
			onKeyDown={(event) => {
				event.stopPropagation();
				if (event.nativeEvent.isComposing || event.keyCode === 229) return;
				if (event.key === "Enter" || event.key === "Escape") {
					event.preventDefault();
					finish(event.key === "Enter" ? event.currentTarget.value : "", true);
				}
			}}
		/>
	);
}

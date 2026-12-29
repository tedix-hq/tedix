import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQuery } from "@/lib/os-query-options";
import { useArchiveWorkspaceItems } from "@/lib/workspace-item-archive";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { useState } from "react";

export function useOutputLibrarySelection() {
	const [ids, setIds] = useState<ReadonlySet<string> | null>(null);
	const queryClient = useQueryClient();
	const remove = (removedIds: readonly string[]) => {
		const removed = new Set(removedIds);
		setIds((current) => {
			if (!current) return null;
			const remaining = new Set([...current].filter((id) => !removed.has(id)));
			return remaining.size ? remaining : null;
		});
	};
	const archive = useArchiveWorkspaceItems((archived) =>
		remove(archived.flatMap((item) => (item.outputId ? [item.outputId] : []))),
	);
	const restore = useMutation({
		mutationKey:
			osQuery.osWorkspaces.outputs.restore.mutationOptions().mutationKey,
		mutationFn: (outputIds: string[]) =>
			Promise.allSettled(
				outputIds.map((outputId) =>
					osApi.osWorkspaces.outputs.restore({ outputId }),
				),
			),
		onSuccess: async (results, outputIds) => {
			const restored = outputIds.filter(
				(_, index) => results[index]?.status === "fulfilled",
			);
			const refusal = results.find((result) => result.status === "rejected");
			if (refusal) {
				toast.error(
					restored.length
						? `Restored ${restored.length} of ${outputIds.length} files`
						: "Could not restore the selected files",
					{ description: fileActionRefusal(refusal.reason, "restore files") },
				);
			} else {
				toast.success(
					`Restored ${restored.length} ${restored.length === 1 ? "file" : "files"}`,
				);
			}
			if (restored.length) remove(restored);
			await refreshWorkspaceItems(queryClient);
		},
	});
	return {
		ids,
		select: (items: readonly OsOutputLibraryItem[]) =>
			setIds(new Set(items.map((item) => item.output.id))),
		toggle: (id: string) =>
			setIds((current) => {
				const next = new Set(current);
				if (!next.delete(id)) next.add(id);
				return next;
			}),
		clear: () => setIds(null),
		remove,
		busy: archive.isPending || restore.isPending,
		archive: (items: readonly OsOutputLibraryItem[]) =>
			archive.mutate(
				items.map(({ output }) => ({
					outputId: output.id,
					workspaceId: output.workspaceId,
					title: output.title,
				})),
			),
		restore: (items: readonly OsOutputLibraryItem[]) =>
			restore.mutate(items.map(({ output }) => output.id)),
	};
}

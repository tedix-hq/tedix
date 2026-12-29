import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import { toast } from "@/components/kumo/toast";
import { useArchiveWithConfirmation } from "@/components/output-archive-confirmation";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { type RowInUseDependent, rowInUseDependents } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import type {
	activeOutputLibraryQueryOptions,
	archivedOutputLibraryQueryOptions,
} from "@/lib/query-options/workspaces";
import { reportWorkspaceArchive } from "@/lib/workspace-item-archive";
import {
	useIsMutating,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { singleOutputResult } from "@tedix/api-contract/schemas/os-output-bulk";
import { useState } from "react";

type OutputLibraryData = {
	items: OsOutputLibraryItem[];
	truncated: boolean;
};

export function useOutputLibraryMutations(
	outputLibraryOptions: ReturnType<typeof activeOutputLibraryQueryOptions>,
	archivedLibraryOptions: ReturnType<typeof archivedOutputLibraryQueryOptions>,
) {
	const queryClient = useQueryClient();
	const archiveWithConfirmation = useArchiveWithConfirmation();
	const [renameTarget, setRenameTarget] = useState<OsOutputLibraryItem | null>(
		null,
	);
	const [deleteTarget, setDeleteTarget] = useState<OsOutputLibraryItem | null>(
		null,
	);
	const [deleteDependents, setDeleteDependents] = useState<RowInUseDependent[]>(
		[],
	);
	const invalidate = () => refreshWorkspaceItems(queryClient);
	const rename = useMutation({
		...osQuery.osWorkspaces.outputs.rename.mutationOptions(),
		onError: (error) =>
			toast.error("Could not rename file", {
				description: fileActionRefusal(error, "rename this file"),
			}),
		onSuccess: ({ output }) => {
			toast.message(`Renamed to “${output.title}”`);
			queryClient.setQueryData<OutputLibraryData>(
				outputLibraryOptions.queryKey,
				(current) =>
					current
						? {
								...current,
								items: current.items.map((item) =>
									item.output.id === output.id ? { ...item, output } : item,
								),
							}
						: current,
			);
			setRenameTarget(null);
			void invalidate();
		},
	});
	const archive = useMutation({
		mutationKey:
			osQuery.osWorkspaces.outputs.archive.mutationOptions().mutationKey,
		mutationFn: (output: Pick<OsOutputLibraryItem["output"], "id" | "title">) =>
			archiveWithConfirmation(output.title, (acknowledgeDependents) =>
				osApi.osWorkspaces.outputs.archive({
					outputId: output.id,
					...(acknowledgeDependents ? { acknowledgeDependents } : {}),
				}),
			),
		onError: (error) =>
			toast.error("Could not archive file", {
				description: fileActionRefusal(error, "archive this file"),
			}),
		onSuccess: (result) => {
			if (!result) return;
			const { output } = singleOutputResult(result);
			reportWorkspaceArchive(queryClient, {
				outputId: output.id,
				workspaceId: output.workspaceId,
				title: output.title,
			});
			queryClient.setQueryData<OutputLibraryData>(
				outputLibraryOptions.queryKey,
				(current) =>
					current
						? {
								...current,
								items: current.items.filter(
									(item) => item.output.id !== output.id,
								),
							}
						: current,
			);
			void invalidate();
		},
	});
	const restoreOptions = osQuery.osWorkspaces.outputs.restore.mutationOptions();
	const restoreFilter = {
		mutationKey: restoreOptions.mutationKey,
		exact: true,
	};
	const isRestoring = useIsMutating(restoreFilter) > 0;
	const restore = useMutation({
		...restoreOptions,
		onError: (error) =>
			toast.error("Could not restore file", {
				description: fileActionRefusal(error, "restore this file"),
			}),
		onSuccess: (result) => {
			const { output } = singleOutputResult(result);
			toast.success(`Restored ${output.title}`);
			queryClient.setQueryData<OutputLibraryData>(
				archivedLibraryOptions.queryKey,
				(current) =>
					current
						? {
								...current,
								items: current.items.filter(
									(item) => item.output.id !== output.id,
								),
							}
						: current,
			);
			void invalidate();
		},
	});
	const restoreOutput = (outputId: string) => {
		// The mutation cache updates before React renders the disabled menu item.
		if (queryClient.isMutating(restoreFilter) === 0)
			restore.mutate({ outputId });
	};
	const remove = useMutation({
		...osQuery.osWorkspaces.outputs.delete.mutationOptions(),
		onError: (error) => {
			const dependents = rowInUseDependents(error);
			if (dependents.length > 0) {
				setDeleteDependents(dependents);
				return;
			}
			toast.error("Could not delete file", {
				description: fileActionRefusal(error, "delete this file"),
			});
		},
		onSuccess: (_, { outputId }) => {
			toast.success(`Deleted ${deleteTarget?.output.title ?? "file"}`);
			queryClient.setQueryData<OutputLibraryData>(
				archivedLibraryOptions.queryKey,
				(current) =>
					current
						? {
								...current,
								items: current.items.filter(
									(item) => item.output.id !== outputId,
								),
							}
						: current,
			);
			setDeleteTarget(null);
			setDeleteDependents([]);
			void invalidate();
		},
	});
	return {
		rename,
		archive,
		restoreOutput,
		isRestoring,
		remove,
		renameTarget,
		setRenameTarget,
		deleteTarget,
		setDeleteTarget,
		deleteDependents,
		setDeleteDependents,
	};
}

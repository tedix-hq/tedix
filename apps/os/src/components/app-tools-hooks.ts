import {
	useMutation,
	useQueryClient,
	type QueryKey,
} from "@tanstack/react-query";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { appAdaptersListQueryOptions } from "@/lib/query-options/apps";
import type {
	AdapterRowData,
	AppToolsListResponse,
	ToolRowData,
} from "./app-tools-shared";

/** Optimistic enable/disable of one tool on the generated list key. */
export function useToggleToolMutation(
	appId: string,
	tool: ToolRowData,
	listKey: QueryKey,
) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (checked: boolean) =>
			checked
				? osApi.appTools.enable({ appId, toolId: tool.id })
				: osApi.appTools.disable({ appId, toolId: tool.id }),
		onMutate: async (checked) => {
			await queryClient.cancelQueries({ queryKey: osQueryKeys.appTools() });
			const previous = queryClient.getQueryData<AppToolsListResponse>(listKey);
			queryClient.setQueryData<AppToolsListResponse>(listKey, (old) =>
				old
					? {
							...old,
							data: old.data.map((row) =>
								row.id === tool.id ? { ...row, enabled: checked } : row,
							),
						}
					: old,
			);
			return { previous };
		},
		onError: (_error, _checked, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error("Failed to update tool");
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({
				queryKey: osQuery.mcpServer.previewToolScopes.key({ type: "query" }),
			});
			// The Overview tab renders the same rows via apps.getByIdWithTools.
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
		onSuccess: (_data, checked) => {
			toast.success(`${tool.title} ${checked ? "enabled" : "disabled"}`);
		},
	});
}

export function useDeleteToolMutation(
	appId: string,
	tool: ToolRowData,
	listKey: QueryKey,
	onDeleted: () => void,
) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => osApi.appTools.delete({ appId, toolId: tool.id }),
		onSuccess: () => {
			queryClient.setQueryData<AppToolsListResponse>(listKey, (old) =>
				old
					? {
							...old,
							data: old.data.filter((row) => row.id !== tool.id),
							pagination: {
								...old.pagination,
								total: Math.max(0, old.pagination.total - 1),
							},
							inventoryTotal: Math.max(0, old.inventoryTotal - 1),
						}
					: old,
			);
			onDeleted();
			toast.success(`${tool.title} deleted`);
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({
				queryKey: osQuery.mcpServer.previewToolScopes.key({ type: "query" }),
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});
}

export function useReorderToolsMutation(appId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (toolIds: string[]) =>
			osApi.appTools.reorder({ appId, toolIds }),
		onError: (error) => toast.error(errorMessage(error)),
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appTools() });
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});
}

export function useToggleAdapterMutation(
	appId: string,
	adapter: AdapterRowData,
	adapterLabel: string,
) {
	const queryClient = useQueryClient();
	const listKey = appAdaptersListQueryOptions(appId).queryKey;
	return useMutation({
		mutationFn: (checked: boolean) =>
			checked
				? osApi.appAdapters.enable({ appId, adapterId: adapter.id })
				: osApi.appAdapters.disable({ appId, adapterId: adapter.id }),
		onMutate: async (checked) => {
			await queryClient.cancelQueries({ queryKey: osQueryKeys.appAdapters() });
			const previous = queryClient.getQueryData(listKey);
			queryClient.setQueryData(listKey, (old) =>
				old
					? {
							...old,
							data: old.data.map((row) =>
								row.id === adapter.id ? { ...row, enabled: checked } : row,
							),
						}
					: old,
			);
			return { previous };
		},
		onError: (_error, _checked, context) => {
			if (context?.previous) {
				queryClient.setQueryData(listKey, context.previous);
			}
			toast.error("Failed to update adapter");
		},
		onSettled: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.appAdapters() });
		},
		onSuccess: (_data, checked) => {
			toast.success(`${adapterLabel} ${checked ? "enabled" : "disabled"}`);
		},
	});
}

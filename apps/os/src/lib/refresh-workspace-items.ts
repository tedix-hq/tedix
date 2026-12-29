import type { QueryClient } from "@tanstack/react-query";
import { osQueryKeys } from "@/lib/os-query-options";

export function refreshWorkspaceItems(queryClient: QueryClient) {
	return Promise.all([
		queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
		queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
		queryClient.invalidateQueries({ queryKey: osQueryKeys.resources() }),
	]);
}

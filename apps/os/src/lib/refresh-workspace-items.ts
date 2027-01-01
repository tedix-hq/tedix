import type { QueryClient } from "@tanstack/react-query";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

export function refreshWorkspaceItems(queryClient: QueryClient) {
	return Promise.all([
		// The Files search uses infinite queries under the same outputs namespace.
		queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.outputs.key(),
		}),
		queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() }),
		queryClient.invalidateQueries({ queryKey: osQueryKeys.resources() }),
	]);
}

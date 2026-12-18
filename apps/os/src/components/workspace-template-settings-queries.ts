import type { QueryClient } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";

export function invalidateTemplateSets(queryClient: QueryClient) {
	return Promise.all([
		queryClient.invalidateQueries({
			queryKey: osQuery.controlPlane.listWorkspaceTemplateSets.key(),
		}),
		queryClient.invalidateQueries({
			queryKey: osQuery.controlPlane.listWorkspaceTemplateSetRevisions.key(),
		}),
	]);
}

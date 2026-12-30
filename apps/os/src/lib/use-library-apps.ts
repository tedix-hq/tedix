import { useQueries, useQuery } from "@tanstack/react-query";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import {
	activeWorkspacesQueryOptions,
	canvasGadgetsQueryOptions,
} from "@/lib/query-options/workspaces";
import { userProfileQueryOptions } from "@/lib/query-options/admin";

export function useLibraryApps() {
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(),
		meta: LIVE_QUERY_META,
	});
	const profile = useQuery(userProfileQueryOptions());
	const lists = useQueries({
		queries: (workspaces.data?.items ?? []).map((workspace) =>
			canvasGadgetsQueryOptions(workspace.id, { excludeOutputEditors: true }),
		),
	});
	return {
		items: lists.flatMap((list, index) =>
			(list.isSuccess ? list.data.items : []).map((gadget) => ({
				gadget,
				workspace: (workspaces.data?.items ?? [])[index]!,
				scope:
					gadget.createdByKind === "user" &&
					gadget.createdById === profile.data?.id
						? "mine"
						: "organization",
			})),
		),
		pending:
			workspaces.isPending ||
			profile.isPending ||
			lists.some((list) => list.isPending),
		failed:
			workspaces.isError ||
			profile.isError ||
			lists.some((list) => list.isError),
		truncated: Boolean(
			workspaces.data?.truncated || lists.some((list) => list.data?.truncated),
		),
		retry: () => {
			void workspaces.refetch();
			if (profile.isError) void profile.refetch();
			for (const list of lists) if (list.isError) void list.refetch();
		},
	};
}

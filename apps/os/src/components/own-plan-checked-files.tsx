import type { ReactNode } from "react";
import { useQueries } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import type { WorkspaceChatComposerFile } from "./workspace-chat-attach";

/**
 * Finds out what a person's own plan misses of the files picked from the
 * workspace. An upload already carries that answer.
 */
export function OwnPlanCheckedFiles({
	workspaceId,
	files,
	children,
}: {
	workspaceId: string;
	files: readonly WorkspaceChatComposerFile[];
	children: (files: readonly WorkspaceChatComposerFile[]) => ReactNode;
}) {
	const misses = useQueries({
		queries: files.map(({ outputId, chatOnly }) =>
			osQuery.osWorkspaces.resources.checkFileForOwnPlan.queryOptions({
				input: { workspaceId, outputId },
				enabled: !chatOnly,
				staleTime: 30_000,
			}),
		),
	});
	return children(
		files.map((file, index) => ({
			...file,
			ownPlanMisses: misses[index]?.data?.ownPlanMisses ?? file.ownPlanMisses,
		})),
	);
}

import { queryOptions } from "@tanstack/react-query";
import type { SearchCreation } from "@tedix/api-contract/schemas/search-creation";
import * as z from "zod";
import { workspaceChatSearchKey } from "./home";

const searchResults = z.array(
	z.object({
		id: z.string(),
		title: z.string().nullable(),
		updatedAt: z.string(),
		pinnedAt: z.string().nullish(),
		match: z.string().optional(),
		matchMessageId: z.string().optional(),
		matchCreatedAt: z.string().optional(),
		newerMessageId: z.string().optional(),
	}),
);

export function workspaceChatSearchOptions(
	organizationId: string | undefined,
	workspaceId: string | undefined,
	search: string | undefined,
	creation?: SearchCreation,
) {
	return queryOptions({
		queryKey: workspaceChatSearchKey(
			organizationId,
			workspaceId,
			search,
			creation,
		),
		enabled: Boolean(workspaceId && (search || creation)),
		queryFn: async ({ signal }) => {
			const params = new URLSearchParams({ search: search ?? "" });
			if (creation?.maker?.kind === "tedi")
				params.set("answerTedi", creation.maker.id);
			if (creation?.createdFrom)
				params.set("createdFrom", creation.createdFrom);
			if (creation?.createdBefore)
				params.set("createdBefore", creation.createdBefore);
			const response = await fetch(`/workspace/${workspaceId}/chat?${params}`, {
				signal,
				credentials: "include",
			});
			if (!response.ok) throw new Error("Could not search workspace messages.");
			return searchResults.parse(await response.json());
		},
	});
}

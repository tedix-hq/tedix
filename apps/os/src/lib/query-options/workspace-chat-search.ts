import { queryOptions } from "@tanstack/react-query";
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
	}),
);

export function workspaceChatSearchOptions(
	organizationId: string | undefined,
	workspaceId: string | undefined,
	search: string | undefined,
) {
	return queryOptions({
		queryKey: workspaceChatSearchKey(organizationId, workspaceId, search),
		enabled: Boolean(workspaceId && search),
		queryFn: async ({ signal }) => {
			const response = await fetch(
				`/workspace/${workspaceId}/chat?search=${encodeURIComponent(search ?? "")}`,
				{ signal, credentials: "include" },
			);
			if (!response.ok) throw new Error("Could not search workspace messages.");
			return searchResults.parse(await response.json());
		},
	});
}

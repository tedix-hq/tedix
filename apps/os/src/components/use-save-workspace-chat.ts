import { useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";
import { toast } from "@/components/kumo/toast";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { tediNamesQueryOptions } from "@/lib/query-options/tedis";
import { downloadWorkspaceChatMarkdown } from "@/lib/workspace-chat-markdown";

/** Download as Markdown for a workspace chat, open or not. */
export function useSaveWorkspaceChat() {
	const directory = useContext(WorkActorDirectoryContext);
	const queryClient = useQueryClient();
	return async (
		chat: { workspaceId: string; conversationId: string },
		title: string,
	) => {
		try {
			// Without the names the file is still complete.
			const roster = await queryClient
				.fetchQuery({ ...tediNamesQueryOptions(), staleTime: 60_000 })
				.catch(() => null);
			const tedis = new Map(
				roster?.data.map((tedi) => [tedi.id, tedi.displayName ?? tedi.name]),
			);
			await downloadWorkspaceChatMarkdown(chat, title, (id, kind) =>
				kind === "tedi"
					? (tedis.get(id) ?? directory.get(`tedi:${id}`)?.name ?? "Tedi")
					: (directory.get(`user:${id}`)?.name ??
						directory.get(`external_agent:${id}`)?.name ??
						"Workspace member"),
			);
		} catch {
			toast.error("Could not download the chat. Try again.");
		}
	};
}

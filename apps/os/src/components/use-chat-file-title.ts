import { useQuery } from "@tanstack/react-query";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import type { ChatPanelTab } from "./chat-panel-context";

/** Read the file's own title when the reply only carries its link. */
export function useChatFileTitle(tab: ChatPanelTab) {
	const detail = useQuery({
		...outputDetailQueryOptions(tab.id),
		enabled: tab.kind === "file",
	});
	return (tab.kind === "file" && detail.data?.output.title) || tab.title;
}

import { useQueryClient } from "@tanstack/react-query";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import { createChatWebMcpDepsLoader } from "./chat-webmcp-deps";
import { buildChatWebMcpTools } from "./chat-webmcp-tools";

/** Register WebMCP tools while the Chat page is mounted. */
export function useChatWebMcpTools(): void {
	const queryClient = useQueryClient();
	useWebMcpTools(
		"chat",
		() => buildChatWebMcpTools(createChatWebMcpDepsLoader(queryClient)),
		[queryClient],
	);
}

import { registerWebMcpScope } from "@tedix/webmcp-core/registry";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

/** Register WebMCP tools while the Chat page is mounted, once their code is here. */
export function useChatWebMcpTools(): void {
	const queryClient = useQueryClient();
	useEffect(() => {
		let unregister: (() => void) | undefined;
		let gone = false;
		void import("./chat-webmcp-scope")
			.then(({ chatWebMcpTools }) => {
				if (!gone)
					unregister = registerWebMcpScope(
						"chat",
						chatWebMcpTools(queryClient),
					);
			})
			.catch(() => undefined);
		return () => {
			gone = true;
			unregister?.();
		};
	}, [queryClient]);
}

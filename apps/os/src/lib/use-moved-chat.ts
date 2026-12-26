import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { osQuery } from "@/lib/os-query-options";

type ChatAddress = { workspaceId: string; conversationId: string };

/**
 * Follows a chat that was moved to another workspace. The page opens the chat
 * at once and asks where it went alongside, so the usual chat that never moved
 * does not wait for the answer.
 */
export function useMovedChat(
	address: ChatAddress | null,
	onMoved: (destination: ChatAddress) => void,
) {
	const { data } = useQuery({
		...osQuery.osWorkspaces.conversations.redirect.queryOptions({
			input: address ?? { workspaceId: "", conversationId: "" },
		}),
		enabled: address !== null,
	});
	const destination = address ? data?.destination : null;
	const follow = useEffectEvent(onMoved);
	useEffect(() => {
		if (destination) follow(destination);
	}, [destination]);
}

/** Opens a chat from the older Home by copying it into the person's chats. */
import { useQueryClient } from "@tanstack/react-query";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import { useEffect, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { LoadingArea } from "@/components/loading-area";
import type { ChatImportAddress } from "@/lib/chat-import-save";
import { germanCopy } from "@/shared/os-copy-de";
import { moveHomeChat } from "@/lib/home-chat-move";
import { osQuery } from "@/lib/os-query-options";

export function HomeChatMove({
	conversation,
	onMoved,
}: {
	conversation: HomeConversation;
	onMoved: (address: ChatImportAddress) => void;
}) {
	const queryClient = useQueryClient();
	const [attempt, setAttempt] = useState(0);
	const [failure, setFailure] = useState<unknown>(null);
	useEffect(() => {
		let current = true;
		setFailure(null);
		moveHomeChat(conversation).then(
			(address) => {
				if (!current) return;
				void queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.workspaces.personal.key(),
				});
				onMoved(address);
			},
			(error: unknown) => {
				if (current) setFailure(error ?? new Error("The chat was not copied."));
			},
		);
		return () => {
			current = false;
		};
	}, [conversation.id, attempt]);
	if (failure)
		return (
			<LoadError
				title={germanCopy(
					"This earlier chat couldn't be opened",
					"Dieser frühere Chat konnte nicht geöffnet werden",
				)}
				error={failure}
				help={germanCopy(
					"Tedix copies an earlier chat into your private chats the first time you open it. The earlier chat is unchanged.",
					"Tedix kopiert einen früheren Chat beim ersten Öffnen in deine privaten Chats. Der frühere Chat bleibt unverändert.",
				)}
				onRetry={() => setAttempt((count) => count + 1)}
			/>
		);
	return (
		<LoadingArea
			className="flex-1"
			label={germanCopy(
				"Copying this earlier chat into your chats",
				"Früherer Chat wird in deine Chats kopiert",
			)}
		/>
	);
}

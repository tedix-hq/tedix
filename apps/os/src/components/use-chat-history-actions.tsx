import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { toast } from "@/components/kumo/toast";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import type { RestoredMessage } from "./workspace-chat-composer";

/** "Edit from here" and "Fork from here" on the open chat's turns. */
export function useChatHistoryActions({
	client,
	restoreComposer,
	onSelectConversation,
}: {
	client: WorkspaceChatClient | null;
	restoreComposer: {
		current: ((messages: RestoredMessage[]) => void) | null;
	};
	onSelectConversation: (conversationId: string | null) => void;
}) {
	const [rewinding, setRewinding] = useState<ChatTurn | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error | null>(null);
	const [forking, setForking] = useState(false);

	const askRewind = (turn: ChatTurn) => {
		setError(null);
		setRewinding(turn);
	};

	const rewind = (turn: ChatTurn) => {
		if (!client) return;
		setPending(true);
		setError(null);
		client.changeHistory("rewind", turn.turnId).then(
			() => {
				setPending(false);
				setRewinding(null);
				// Follow-ups the turn read leave with it, so they come back too.
				restoreComposer.current?.([
					turn,
					...(turn.added ?? []).filter(
						(message) => message.authorId === turn.authorId,
					),
				]);
			},
			(reason: Error) => {
				setPending(false);
				setError(reason);
			},
		);
	};

	const fork = (turn: ChatTurn) => {
		if (!client || forking) return;
		setForking(true);
		client.changeHistory("fork", turn.turnId).then(
			(conversationId) => {
				setForking(false);
				onSelectConversation(conversationId);
			},
			(reason: Error) => {
				setForking(false);
				toast.error(reason.message);
			},
		);
	};

	const confirmRewind = (
		<ConfirmDialog
			confirmLabel="Edit from here"
			description="This message and everything after it leave the chat and the agent’s history, and your message goes back to the message box. Changes already made, such as edited files, sent messages or scheduled tasks, are not undone."
			error={error}
			isPending={pending}
			onConfirm={() => rewinding && rewind(rewinding)}
			onOpenChange={(open) => {
				if (!open && !pending) setRewinding(null);
			}}
			open={rewinding !== null}
			pendingLabel="Rewinding…"
			title="Edit from here"
		/>
	);

	return { askRewind, fork, confirmRewind };
}

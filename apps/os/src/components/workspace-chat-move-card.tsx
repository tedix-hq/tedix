import { ArrowsLeftRight } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { showChatMoveReceipt } from "@/components/chat-move-dialog";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link as KumoLink } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	useAfterChatMove,
	useMoveChat,
	useRefreshMovedChat,
} from "@/lib/chat-move";
import { ChatCard } from "@/components/workspace-chat-card";
import { osApi } from "@/lib/api";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import type { ChatMoveProposal } from "@/lib/workspace-chat-state";

const declinedKey = (requestId: string) => `tedix:move-declined:${requestId}`;

function wasDeclined(requestId: string) {
	try {
		return localStorage.getItem(declinedKey(requestId)) === "1";
	} catch {
		return false;
	}
}

function rememberDeclined(requestId: string) {
	try {
		localStorage.setItem(declinedKey(requestId), "1");
	} catch {
		// The decline is still saved as the person's memory on the server.
	}
}

/**
 * The tedi's suggestion to move the chat, in its own words. Showing it changes
 * nothing: only the two buttons act, and the visibility notice is shown before
 * the move button can be pressed.
 */
function MoveProposalCard({
	chatName,
	targetName,
	reason,
	visibilityNotice,
	busy,
	error,
	onMove,
	onDecline,
}: {
	/** Another chat's name; without it the card is about this chat. */
	chatName?: string;
	targetName: string;
	reason: string;
	visibilityNotice: string | null;
	busy: boolean;
	error: string | null;
	onMove: () => void;
	onDecline: () => void;
}) {
	return (
		<ChatCard
			data-testid="workspace-chat-move-proposal"
			icon={<ArrowsLeftRight />}
			title={`Move ${chatName ?? "this chat"} to ${targetName}?`}
			attention
			actions={
				<>
					<Button
						size="sm"
						loading={busy}
						disabled={busy}
						onClick={onMove}
						data-testid="workspace-chat-move-accept"
					>
						{`Move to ${targetName}`}
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={onDecline}
						data-testid="workspace-chat-move-decline"
					>
						Not now
					</Button>
				</>
			}
		>
			<Text role="body">{reason}</Text>
			{visibilityNotice ? (
				<Alert>
					<AlertDescription>{visibilityNotice}</AlertDescription>
				</Alert>
			) : chatName ? (
				<Text role="caption" tone="secondary">
					{`People who can open ${targetName} will be able to open the chat there.`}
				</Text>
			) : null}
			{error ? (
				<Alert variant="destructive">
					<AlertDescription>{error}</AlertDescription>
				</Alert>
			) : null}
		</ChatCard>
	);
}

/**
 * Resolves the proposal for the person reading: the destination's name and
 * visibility notice come from the workspaces they can write to, so a viewer
 * who cannot write there sees no card. Accepting moves the chat and saves the
 * tedi's reason as the person's memory; declining saves that and moves nothing.
 */
export function WorkspaceMoveProposalCard({
	workspaceId,
	proposal,
}: {
	workspaceId: string;
	proposal: ChatMoveProposal;
}) {
	const { otherChat } = proposal;
	const chat = otherChat
		? { workspaceId: otherChat.workspaceId, conversationId: otherChat.id }
		: { workspaceId, conversationId: proposal.conversationId };
	const chatName = otherChat
		? otherChat.title
			? `“${otherChat.title}”`
			: "your untitled chat"
		: undefined;
	const queryClient = useQueryClient();
	const afterMove = useAfterChatMove();
	const moveChat = useMoveChat();
	const refreshMoved = useRefreshMovedChat();
	const [declined, setDeclined] = useState(() =>
		wasDeclined(proposal.requestId),
	);
	const targets = useQuery(
		osQuery.osWorkspaces.conversations.moveTargets.queryOptions({
			input: { workspaceId: chat.workspaceId },
		}),
	);
	// This chat moves together with its card. Another chat leaves the card behind.
	const redirectOptions =
		osQuery.osWorkspaces.conversations.redirect.queryOptions({ input: chat });
	const redirect = useQuery({
		...redirectOptions,
		enabled: Boolean(otherChat),
	});
	const target = targets.data?.items.find(
		({ id }) => id === proposal.targetWorkspaceId,
	);
	const move = useMutation({
		mutationFn: (selected: NonNullable<typeof target>) =>
			moveChat({
				...chat,
				targetWorkspaceId: selected.id,
				confirmVisibility: Boolean(selected.visibilityNotice),
				proposal: { reason: proposal.reason },
			}),
		onSuccess: ({ destination, sourceName }, selected) => {
			if (otherChat) {
				queryClient.setQueryData(redirectOptions.queryKey, { destination });
				refreshMoved();
			} else {
				afterMove(destination);
			}
			showChatMoveReceipt({
				source: { id: chat.workspaceId, name: sourceName },
				destination,
				destinationName: selected.name,
				onReturned: otherChat ? refreshMoved : afterMove,
			});
		},
	});
	const decline = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.conversations.declineMove({
				...chat,
				targetWorkspaceId: proposal.targetWorkspaceId,
				reason: proposal.reason,
			}),
		onSuccess: () => {
			rememberDeclined(proposal.requestId);
			setDeclined(true);
		},
	});
	const moved = redirect.data?.destination;
	if (moved) {
		const place = targets.data?.items.find(
			({ id }) => id === moved.workspaceId,
		);
		return (
			<ChatCard
				data-testid="workspace-chat-moved"
				icon={<ArrowsLeftRight />}
				title={`Moved ${chatName} to ${place?.name ?? "another workspace"}`}
				actions={
					<Button
						size="sm"
						variant="outline"
						render={
							<KumoLink
								variant="plain"
								href={`/chat?conversation=${encodeURIComponent(tediChatConversationId(moved.workspaceId, moved.conversationId))}`}
							/>
						}
					>
						Open chat
					</Button>
				}
			/>
		);
	}
	if (declined || !target || (otherChat && redirect.isPending)) return null;
	const failure = move.isError
		? errorMessage(move.error, "Could not move the chat")
		: decline.isError
			? errorMessage(decline.error, "Could not save Not now")
			: null;
	return (
		<MoveProposalCard
			chatName={chatName}
			targetName={target.name}
			reason={proposal.reason}
			visibilityNotice={target.visibilityNotice}
			busy={move.isPending || decline.isPending}
			error={failure}
			onMove={() => {
				decline.reset();
				move.mutate(target);
			}}
			onDecline={() => {
				move.reset();
				decline.mutate();
			}}
		/>
	);
}

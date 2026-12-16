import { ArrowsLeftRight } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { moveChat, useAfterChatMove } from "@/components/chat-move-dialog";
import { ChatCard } from "@/components/workspace-chat-card";
import { osApi } from "@/lib/api";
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
	targetName,
	reason,
	visibilityNotice,
	busy,
	error,
	onMove,
	onDecline,
}: {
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
			title={`Move this chat to ${targetName}?`}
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
	const afterMove = useAfterChatMove();
	const [declined, setDeclined] = useState(() =>
		wasDeclined(proposal.requestId),
	);
	const targets = useQuery(
		osQuery.osWorkspaces.conversations.moveTargets.queryOptions({
			input: { workspaceId },
		}),
	);
	const target = targets.data?.items.find(
		({ id }) => id === proposal.targetWorkspaceId,
	);
	const move = useMutation({
		mutationFn: () =>
			moveChat({
				workspaceId,
				conversationId: proposal.conversationId,
				targetWorkspaceId: proposal.targetWorkspaceId,
				confirmVisibility: Boolean(target?.visibilityNotice),
				proposal: { reason: proposal.reason },
			}),
		onSuccess: ({ destination }) => afterMove(destination),
	});
	const decline = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.conversations.declineMove({
				workspaceId,
				conversationId: proposal.conversationId,
				targetWorkspaceId: proposal.targetWorkspaceId,
				reason: proposal.reason,
			}),
		onSuccess: () => {
			rememberDeclined(proposal.requestId);
			setDeclined(true);
		},
	});
	if (declined || !target) return null;
	const failure = move.isError
		? errorMessage(move.error, "Could not move the chat")
		: decline.isError
			? errorMessage(decline.error, "Could not save Not now")
			: null;
	return (
		<MoveProposalCard
			targetName={target.name}
			reason={proposal.reason}
			visibilityNotice={target.visibilityNotice}
			busy={move.isPending || decline.isPending}
			error={failure}
			onMove={() => {
				decline.reset();
				move.mutate();
			}}
			onDecline={() => {
				move.reset();
				decline.mutate();
			}}
		/>
	);
}

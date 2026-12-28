import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Radio } from "@/components/kumo/radio";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

const movingChats = new Set<string>();

/**
 * True while a move of this chat runs. The chat disappears from its old
 * workspace first; the move then opens it at its new address, so the old
 * thread must not treat that disappearance as a delete.
 */
export function chatIsMoving(
	workspaceId: string,
	conversationId: string,
): boolean {
	return movingChats.has(`${workspaceId}:${conversationId}`);
}

/** Moves a chat, marking it as moving until the navigation that follows has run. */
export async function moveChat(
	input: Parameters<typeof osApi.osWorkspaces.conversations.move>[0],
) {
	const key = `${input.workspaceId}:${input.conversationId}`;
	movingChats.add(key);
	try {
		return await osApi.osWorkspaces.conversations.move(input);
	} finally {
		// Outlast the navigation, which runs in the caller's onSuccess.
		setTimeout(() => movingChats.delete(key), 5000);
	}
}

/** After a chat moved: refresh what lists it. */
export function useRefreshMovedChat() {
	const queryClient = useQueryClient();
	return () => {
		void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
		void queryClient.invalidateQueries({
			queryKey: osQuery.workspaceUnread.recentChats.key(),
		});
	};
}

/** After a chat moved: refresh what lists it and open it where it now lives. */
export function useAfterChatMove() {
	const navigate = useNavigate();
	const refresh = useRefreshMovedChat();
	return (destination: { workspaceId: string; conversationId: string }) => {
		refresh();
		void navigate({
			to: "/chat",
			search: {
				conversation: tediChatConversationId(
					destination.workspaceId,
					destination.conversationId,
				),
			},
			replace: true,
		});
	};
}

export function ChatMoveDialog({
	workspaceId,
	conversationId,
	open = true,
	onClose,
}: {
	workspaceId: string;
	conversationId: string;
	open?: boolean;
	onClose: () => void;
}) {
	const afterMove = useAfterChatMove();
	const [targetId, setTargetId] = useState("");
	const targets = useQuery({
		...osQuery.osWorkspaces.conversations.moveTargets.queryOptions({
			input: { workspaceId },
		}),
		enabled: open,
	});
	const target = targets.data?.items.find(({ id }) => id === targetId);
	const move = useMutation({
		mutationFn: ({ id, visibilityNotice }: NonNullable<typeof target>) =>
			moveChat({
				workspaceId,
				conversationId,
				targetWorkspaceId: id,
				confirmVisibility: Boolean(visibilityNotice),
			}),
		onSuccess: ({ destination }) => {
			onClose();
			afterMove(destination);
		},
	});
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !move.isPending && onClose()}
			onOpenChangeComplete={(next) => {
				if (!next) {
					setTargetId("");
					move.reset();
				}
			}}
		>
			<DialogContent size="sm" showCloseButton={!move.isPending}>
				<DialogHeader>
					<DialogTitle>Move chat to workspace</DialogTitle>
					<DialogDescription>
						The chat, its history and the outputs it created will move together.
					</DialogDescription>
				</DialogHeader>
				{targets.isPending ? (
					<LoadingArea label="Loading workspaces" />
				) : targets.isError ? (
					<LoadError
						title="Could not load writable workspaces"
						error={targets.error}
						onRetry={() => void targets.refetch()}
						retrying={targets.isFetching}
					/>
				) : targets.data.items.length ? (
					<Radio.Group
						legend="Destination workspace"
						value={targetId}
						onValueChange={(id) => {
							setTargetId(id);
							move.reset();
						}}
						disabled={move.isPending}
						className="[&_[data-kumo-part=items]]:max-h-64 [&_[data-kumo-part=items]]:overflow-y-auto"
					>
						{targets.data.items.map(({ id, name }) => (
							<Radio.Item key={id} value={id} label={name} />
						))}
					</Radio.Group>
				) : (
					<p>No other writable workspaces.</p>
				)}
				{target?.visibilityNotice ? (
					<Alert>
						<AlertDescription>{target.visibilityNotice}</AlertDescription>
					</Alert>
				) : null}
				{move.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(move.error, "Could not move the chat")}
						</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					<Button variant="outline" disabled={move.isPending} onClick={onClose}>
						Cancel
					</Button>
					<Button
						loading={move.isPending}
						disabled={!target || move.isPending}
						onClick={() => target && move.mutate(target)}
					>
						{target ? `Move to ${target.name}` : "Move"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

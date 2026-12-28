/**
 * Sharing one chat with a guest from the chat itself: the dialog that makes
 * and stops the link, and the guest's messages waiting to be approved.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { LoadingArea } from "@/components/loading-area";
import { ChatCard } from "@/components/workspace-chat-card";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

/** How often the sharer's chat looks for what the guest sent. */
const WAITING_POLL_MS = 4_000;

const REFUSALS = {
	personal_account:
		"This chat read a personal account, so it cannot be shared.",
	archived: "Restore this chat before sharing it.",
	gone: "This chat no longer exists.",
	no_access: "You need to be able to send messages here to share this chat.",
} as const;

interface ChatAddress {
	workspaceId: string;
	conversationId: string;
}

function guestChatQuery(input: ChatAddress) {
	return osQuery.osShares.shares.chats.get.queryOptions({ input });
}

export function GuestShareDialog({
	workspaceId,
	conversationId,
	onClose,
}: ChatAddress & { onClose: () => void }) {
	const cache = useQueryClient();
	const address = { workspaceId, conversationId };
	const state = useQuery({
		...guestChatQuery(address),
		staleTime: 0,
		refetchInterval: WAITING_POLL_MS,
	});
	const refresh = () =>
		cache.invalidateQueries({ queryKey: guestChatQuery(address).queryKey });
	const create = useMutation({
		mutationFn: () => osApi.osShares.shares.chats.create(address),
		onSettled: refresh,
	});
	const stop = useMutation({
		mutationFn: () => osApi.osShares.shares.chats.stop(address),
		onSuccess: () => create.reset(),
		onSettled: refresh,
	});
	const share = state.data?.share;
	const blocked = state.data
		? !state.data.enabled
			? "Your organization turned guest links off."
			: state.data.refusal
				? REFUSALS[state.data.refusal]
				: null
		: null;
	const error = create.error ?? stop.error;
	const url = create.data?.url;
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Share with guest</DialogTitle>
					<DialogDescription>
						One person, without an account, reads this chat for 24 hours in one
						browser. What they send waits for your approval. They see every
						message here and the names of the steps taken.
					</DialogDescription>
				</DialogHeader>
				{state.isPending ? (
					<LoadingArea className="h-16" />
				) : state.isError ? (
					<LoadError
						title="Sharing could not be loaded"
						error={state.error}
						onRetry={() => void state.refetch()}
						retrying={state.isFetching}
					/>
				) : blocked ? (
					<Alert>
						<AlertDescription>{blocked}</AlertDescription>
					</Alert>
				) : (
					<div className="grid gap-2">
						{url ? (
							<Input
								aria-label="Guest link"
								onFocus={(event) => event.currentTarget.select()}
								readOnly
								value={url}
							/>
						) : null}
						<Text as="p" role="label" tone="secondary" className="m-0">
							{share
								? `Shared until ${absoluteTime(share.expiresAt)}. ${share.opened ? "A browser has opened the link." : "Nobody has opened it yet."}${url ? " Copy it now: it is not shown again." : ""}`
								: "This chat is not shared."}
						</Text>
					</div>
				)}
				{error ? (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(error, "Try again.")}
						</AlertDescription>
					</Alert>
				) : null}
				<DialogFooter>
					{share ? (
						<Button
							disabled={stop.isPending}
							onClick={() => stop.mutate()}
							variant="destructive"
						>
							Stop sharing
						</Button>
					) : null}
					{url ? (
						<Button
							onClick={() => {
								void navigator.clipboard.writeText(url).then(
									() => toast.success("Link copied"),
									() => toast.error("Copy the link from the box."),
								);
							}}
						>
							Copy link
						</Button>
					) : state.data && !blocked ? (
						<Button disabled={create.isPending} onClick={() => create.mutate()}>
							{share ? "Make a new link" : "Create link"}
						</Button>
					) : null}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * What the guest sent, for the person who shared the chat. Send runs it as a
 * normal message of theirs; nothing runs before that.
 */
export function GuestRequests({
	workspaceId,
	conversationId,
	canSend,
	onSend,
}: ChatAddress & { canSend: boolean; onSend: (text: string) => void }) {
	const cache = useQueryClient();
	const address = { workspaceId, conversationId };
	const state = useQuery({
		...guestChatQuery(address),
		refetchInterval: (query) =>
			query.state.data?.share?.mine ? WAITING_POLL_MS : false,
	});
	const decide = useMutation({
		mutationFn: (input: { requestId: string; decision: "send" | "dismiss" }) =>
			osApi.osShares.shares.chats.decide({ ...address, ...input }),
		onSuccess: ({ text }) => {
			if (text) onSend(text);
		},
		onError: (error) => toast.error(errorMessage(error, "Try again.")),
		onSettled: () =>
			cache.invalidateQueries({ queryKey: guestChatQuery(address).queryKey }),
	});
	return (state.data?.requests ?? []).map((request) => (
		<ChatCard
			key={request.id}
			title="A guest asks to send"
			className="workspace-chat-notice"
			attention
			actions={
				<>
					<Button
						disabled={!canSend || decide.isPending}
						onClick={() =>
							decide.mutate({ requestId: request.id, decision: "send" })
						}
						size="sm"
					>
						Send
					</Button>
					<Button
						disabled={decide.isPending}
						onClick={() =>
							decide.mutate({ requestId: request.id, decision: "dismiss" })
						}
						size="sm"
						variant="outline"
					>
						Dismiss
					</Button>
				</>
			}
		>
			<Text as="p" className="m-0 max-h-40 overflow-y-auto whitespace-pre-wrap">
				{request.text}
			</Text>
		</ChatCard>
	));
}

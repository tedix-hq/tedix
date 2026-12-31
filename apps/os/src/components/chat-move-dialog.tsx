import { useMutation, useQuery } from "@tanstack/react-query";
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
import { toast } from "@/components/kumo/toast";
import { LoadingArea } from "@/components/loading-area";
import {
	type ChatAddress,
	useAfterChatMove,
	useMoveChat,
} from "@/lib/chat-move";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

type MoveDialogProps = ChatAddress & {
	open?: boolean;
	onClose: () => void;
};

export function ChatMoveDialog(props: MoveDialogProps) {
	const afterMove = useAfterChatMove();
	return (
		<ChatMoveDialogForm
			{...props}
			onMoved={(destination, sourceName, destinationName) => {
				afterMove(destination);
				showChatMoveReceipt({
					source: { id: props.workspaceId, name: sourceName },
					destination,
					destinationName,
					onReturned: afterMove,
				});
			}}
		/>
	);
}

function ChatMoveDialogForm({
	workspaceId,
	conversationId,
	open = true,
	onClose,
	returnTo,
	onMoved,
}: MoveDialogProps & {
	returnTo?: { id: string; name: string };
	onMoved: (
		destination: ChatAddress,
		sourceName: string,
		destinationName: string,
	) => void;
}) {
	const moveChat = useMoveChat();
	const [targetId, setTargetId] = useState("");
	const targets = useQuery({
		...osQuery.osWorkspaces.conversations.moveTargets.queryOptions({
			input: { workspaceId },
		}),
		enabled: open,
		...(returnTo ? { staleTime: 0 } : {}),
	});
	const target = targets.data?.items.find(
		({ id }) => id === (returnTo?.id ?? targetId),
	);
	const move = useMutation({
		mutationFn: ({ id, visibilityNotice }: NonNullable<typeof target>) =>
			moveChat({
				workspaceId,
				conversationId,
				targetWorkspaceId: id,
				confirmVisibility: Boolean(visibilityNotice),
			}),
		onSuccess: ({ destination, sourceName }, selected) => {
			onClose();
			onMoved(destination, sourceName, selected.name);
		},
		onError: () => void targets.refetch(),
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
					<DialogTitle>
						{returnTo
							? `Move chat back to ${returnTo.name}?`
							: "Move chat to workspace"}
					</DialogTitle>
					<DialogDescription>
						{returnTo
							? "Moving back can’t retract anything people already saw."
							: "The chat, its history and the outputs it created will move together."}
					</DialogDescription>
				</DialogHeader>
				{targets.isPending ||
				(returnTo && targets.isFetching && !targets.isError) ? (
					<LoadingArea label="Loading workspaces" />
				) : targets.isError ? (
					<LoadError
						title="Could not load writable workspaces"
						error={targets.error}
						onRetry={() => void targets.refetch()}
						retrying={targets.isFetching}
					/>
				) : returnTo ? (
					target ? null : (
						<p>You can no longer move this chat to {returnTo.name}.</p>
					)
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
						disabled={
							!target ||
							targets.isError ||
							move.isPending ||
							(Boolean(returnTo) && targets.isFetching)
						}
						onClick={() => target && move.mutate(target)}
					>
						{returnTo
							? "Move back"
							: target
								? `Move to ${target.name}`
								: "Move"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

type ChatMoveReceipt = {
	source: { id: string; name: string };
	destination: ChatAddress;
	destinationName: string;
	onReturned: (destination: ChatAddress) => void;
};

export function showChatMoveReceipt(receipt: ChatMoveReceipt) {
	const id = toast.success(
		`Chat moved from ${receipt.source.name} to ${receipt.destinationName}`,
		{
			duration: 0,
			description: (
				<ChatMoveReceiptDetails
					{...receipt}
					onDismiss={() => toast.dismiss(id)}
				/>
			),
		},
	);
}

function ChatMoveReceiptDetails({
	source,
	destination,
	destinationName,
	onReturned,
	onDismiss,
}: ChatMoveReceipt & { onDismiss: () => void }) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<span>
				People in {destinationName} may already have seen this chat. Moving back
				can’t retract what they saw.
			</span>
			<Button
				size="sm"
				variant="outline"
				className="mt-2 mr-px mb-px ml-px"
				onClick={() => setOpen(true)}
			>
				Move back
			</Button>
			<ChatMoveDialogForm
				{...destination}
				open={open}
				returnTo={source}
				onClose={() => setOpen(false)}
				onMoved={(address, fromName, toName) => {
					onReturned(address);
					onDismiss();
					toast.success(`Chat moved back from ${fromName} to ${toName}`);
				}}
			/>
		</>
	);
}

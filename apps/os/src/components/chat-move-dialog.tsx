import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { moveChat, useAfterChatMove } from "@/lib/chat-move";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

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

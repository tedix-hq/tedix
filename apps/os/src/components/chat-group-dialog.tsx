import { Folder } from "@phosphor-icons/react";
import {
	CHAT_GROUP_NAME_LIMIT,
	type ChatGroupsChange,
} from "@tedix/api-contract/schemas/chat-groups";
import { useRef, useState } from "react";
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
import type { ChatGroupsControl } from "@/lib/chat-groups";

/** Picks a folder for chats or names a new one; without chats, only the latter. */
export function ChatGroupDialog({
	chatIds,
	control: { groups, change },
	onClose,
	onDone,
}: {
	/** Full chat ids. Null: closed. */
	chatIds: readonly string[] | null;
	control: ChatGroupsControl;
	onClose: () => void;
	onDone?: () => void;
}) {
	const [name, setName] = useState("");
	const adding = !!chatIds?.length;
	/** Made once the dialog is gone, so the focus is back on the chat it moves. */
	const chosen = useRef<ChatGroupsChange | null>(null);
	const finish = (next: ChatGroupsChange) => {
		chosen.current = next;
		onDone?.();
		onClose();
	};
	return (
		<Dialog
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			onOpenChangeComplete={(open) => {
				if (open) return;
				setName("");
				if (chosen.current) change(chosen.current);
				chosen.current = null;
			}}
			open={chatIds !== null}
		>
			<DialogContent size="sm">
				<form
					className="contents"
					onSubmit={(event) => {
						event.preventDefault();
						const next = name.trim();
						if (!next || !chatIds) return;
						finish({ action: "create", name: next, chatIds: [...chatIds] });
					}}
				>
					<DialogHeader>
						<DialogTitle>{adding ? "Add to folder" : "New folder"}</DialogTitle>
						<DialogDescription>
							Folders are only in your own chat list. They don’t change who can
							open a chat.
						</DialogDescription>
					</DialogHeader>
					{adding && groups.length > 0 ? (
						<div className="grid max-h-60 gap-1 overflow-y-auto">
							{groups.map((group) => (
								<Button
									className="w-full min-w-0 justify-start gap-2"
									icon={<Folder aria-hidden size={14} />}
									key={group.id}
									onClick={() => {
										finish({
											action: "place",
											chatIds: [...chatIds],
											groupId: group.id,
										});
									}}
									type="button"
									variant="ghost"
								>
									<span className="truncate">{group.name}</span>
								</Button>
							))}
						</div>
					) : null}
					<Input
						autoFocus
						label={adding && groups.length > 0 ? "Or a new folder" : "Name"}
						maxLength={CHAT_GROUP_NAME_LIMIT}
						onChange={(event) => setName(event.target.value)}
						value={name}
					/>
					<DialogFooter>
						<Button onClick={onClose} type="button" variant="secondary">
							Cancel
						</Button>
						<Button disabled={!name.trim()} type="submit">
							Create folder
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

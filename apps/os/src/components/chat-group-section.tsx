import {
	ArrowDown,
	ArrowUp,
	CaretDown,
	CaretRight,
	DotsThree,
	FolderMinus,
	PencilSimple,
} from "@phosphor-icons/react";
import {
	CHAT_GROUP_NAME_LIMIT,
	type ChatGroup,
} from "@tedix/api-contract/schemas/chat-groups";
import { type DragEvent, type ReactNode, useRef, useState } from "react";
import { afterMenuCloses } from "@/components/conversation-list-row";
import { RenameField } from "@/components/conversation-rename-field";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { UnreadBadge } from "@/components/unread-badge";
import type { ChatGroupsControl } from "@/lib/chat-groups";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";

const CHATS = "application/x-tedix-chats";
const GROUP = "application/x-tedix-chat-group";

/** A long press on a touch screen opens the menu; only a mouse drags. */
export const canDragChats = () =>
	typeof window !== "undefined" &&
	!!window.matchMedia?.("(pointer: fine)").matches;

/** A workspace chat dragged from a list, to mention it in a message. */
export type DraggedChat = {
	workspaceId: string;
	conversationId: string;
	title: string;
};
const MENTIONS = "application/x-tedix-chat-mentions";

export function dragChats(
	transfer: DataTransfer,
	chats: readonly { fullId: string; title: string }[],
) {
	transfer.effectAllowed = "copyMove";
	transfer.setData(CHATS, JSON.stringify(chats.map(({ fullId }) => fullId)));
	const workspaceChats = chats.flatMap(({ fullId, title }): DraggedChat[] => {
		const address = parseTediChatConversationId(fullId);
		return address ? [{ ...address, title }] : [];
	});
	if (workspaceChats.length)
		transfer.setData(MENTIONS, JSON.stringify(workspaceChats));
}

export const carriesChats = (transfer: DataTransfer) =>
	transfer.types.includes(MENTIONS);

export const draggedChats = (transfer: DataTransfer) =>
	JSON.parse(transfer.getData(MENTIONS) || "[]") as DraggedChat[];

/** Where a group lands when it is dropped on another: it takes that place. */
function placeInstead(
	groups: readonly ChatGroup[],
	movedId: string,
	overId: string,
): string | null {
	const from = groups.findIndex((group) => group.id === movedId);
	const to = groups.findIndex((group) => group.id === overId);
	return from < to ? (groups[to + 1]?.id ?? null) : overId;
}

/**
 * A section of the chat list that takes dropped chats. On one of the person's
 * groups they join it, elsewhere they leave the group they were in.
 */
export function ChatDropSection({
	control,
	group,
	children,
	...props
}: {
	/** Absent: nothing can be dropped here. */
	control?: ChatGroupsControl;
	group?: ChatGroup;
	children: ReactNode;
	"aria-labelledby"?: string;
}) {
	const [over, setOver] = useState(false);
	const takes = ({ dataTransfer }: DragEvent) =>
		!!control?.groups.length &&
		(dataTransfer.types.includes(CHATS) ||
			(!!group && dataTransfer.types.includes(GROUP)));
	return (
		<section
			{...props}
			className="min-w-0 rounded-lg data-drop-target:ring-2 data-drop-target:ring-kumo-focus"
			data-chat-group={group?.id}
			data-drop-target={over || undefined}
			onDragLeave={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null))
					setOver(false);
			}}
			onDragOver={(event) => {
				if (!takes(event)) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "move";
				setOver(true);
			}}
			onDrop={(event) => {
				setOver(false);
				if (!control || !takes(event)) return;
				event.preventDefault();
				const moved = event.dataTransfer.getData(GROUP);
				if (moved && group) {
					if (moved !== group.id)
						control.change({
							action: "move",
							groupId: moved,
							beforeGroupId: placeInstead(control.groups, moved, group.id),
						});
					return;
				}
				const grouped = new Set(control.groups.flatMap((g) => g.chatIds));
				const chatIds = (
					JSON.parse(event.dataTransfer.getData(CHATS) || "[]") as string[]
				).filter((id) =>
					group ? !group.chatIds.includes(id) : grouped.has(id),
				);
				if (chatIds.length)
					control.change({
						action: "place",
						chatIds: chatIds.slice(0, 200),
						groupId: group?.id ?? null,
					});
			}}
		>
			{children}
		</section>
	);
}

/** A group's name: folds it, drags it, and holds its menu. */
export function ChatGroupHeading({
	control: { groups, change, remove },
	group,
	id,
	count,
	unread,
}: {
	control: ChatGroupsControl;
	group: ChatGroup;
	id: string;
	/** Chats of it in this list. */
	count: number;
	unread: number;
}) {
	const [renaming, setRenaming] = useState(false);
	const toggle = useRef<HTMLButtonElement>(null);
	const at = groups.findIndex((entry) => entry.id === group.id);
	const move = (by: -1 | 1) => {
		const beside = groups[at + by];
		if (!beside) return;
		change({
			action: "move",
			groupId: group.id,
			beforeGroupId: placeInstead(groups, group.id, beside.id),
		});
		// Moving its section in the page takes the focus away.
		requestAnimationFrame(() => toggle.current?.focus());
	};
	const doneRenaming = () => {
		setRenaming(false);
		requestAnimationFrame(() => {
			if (document.activeElement === document.body) toggle.current?.focus();
		});
	};
	if (renaming)
		return (
			<div className="mb-1 flex min-w-0 px-1">
				<RenameField
					label="Folder name"
					maxLength={CHAT_GROUP_NAME_LIMIT}
					onCancel={doneRenaming}
					onSave={(name) => {
						change({ action: "rename", groupId: group.id, name });
						doneRenaming();
					}}
					title={group.name}
				/>
			</div>
		);
	const Caret = group.folded ? CaretRight : CaretDown;
	return (
		<div
			className="group/heading relative mb-1 rounded-lg hover:bg-kumo-tint"
			draggable={canDragChats() || undefined}
			onDragStart={(event) => {
				event.dataTransfer.effectAllowed = "move";
				event.dataTransfer.setData(GROUP, group.id);
			}}
		>
			<h3 className="m-0" id={id}>
				<Button
					aria-expanded={!group.folded}
					aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
					className="min-h-8 w-full min-w-0 justify-start gap-1.5 bg-transparent px-3 pr-10 text-left hover:bg-transparent max-sm:min-h-11 coarse:min-h-11"
					onClick={() =>
						change({
							action: "fold",
							groupId: group.id,
							folded: !group.folded,
						})
					}
					onKeyDown={(event) => {
						if (!event.altKey) return;
						const by =
							event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
						if (!by) return;
						event.preventDefault();
						move(by);
					}}
					ref={toggle}
					variant="ghost"
				>
					<Caret aria-hidden className="shrink-0" size={12} />
					<Text
						as="span"
						className="min-w-0"
						role="label"
						tone="secondary"
						truncate
						weight="medium"
					>
						{group.name}
					</Text>
					<Text as="span" className="shrink-0" role="label" tone="secondary">
						{count}
					</Text>
					{group.folded ? (
						<UnreadBadge count={unread} label="unread in this folder" />
					) : null}
				</Button>
			</h3>
			<DropdownMenu>
				<WithTooltip label={`Actions for ${group.name}`}>
					<DropdownMenuTrigger
						render={
							<Button
								aria-label={`Actions for ${group.name}`}
								className="absolute top-1/2 right-1 -translate-y-1/2 bg-transparent text-kumo-subtle opacity-0 hover:bg-kumo-tint group-focus-within/heading:opacity-100 group-hover/heading:opacity-100 data-[popup-open]:opacity-100 max-sm:opacity-100 coarse:opacity-100"
								size="icon-sm"
								variant="ghost"
							/>
						}
					>
						<DotsThree aria-hidden size={16} weight="bold" />
					</DropdownMenuTrigger>
				</WithTooltip>
				<DropdownMenuContent align="end">
					<DropdownMenuItem
						onClick={() => afterMenuCloses(() => setRenaming(true))}
					>
						<PencilSimple aria-hidden size={14} />
						Rename
					</DropdownMenuItem>
					<DropdownMenuItem disabled={at <= 0} onClick={() => move(-1)}>
						<ArrowUp aria-hidden size={14} />
						Move up
					</DropdownMenuItem>
					<DropdownMenuItem
						disabled={at === groups.length - 1}
						onClick={() => move(1)}
					>
						<ArrowDown aria-hidden size={14} />
						Move down
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => remove(group)}>
						<FolderMinus aria-hidden size={14} />
						Remove folder
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

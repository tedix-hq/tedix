import {
	Archive,
	ArrowCounterClockwise,
	CheckCircle,
	Circle,
	Clock,
	EnvelopeSimple,
	EnvelopeSimpleOpen,
	FolderMinus,
	FolderPlus,
	Sparkle,
	Trash,
} from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import { useState } from "react";
import { ChatGroupDialog } from "@/components/chat-group-dialog";
import { changeConversation } from "@/components/chat-sidebar-mutations";
import { ChatSnoozeDialog } from "@/components/chat-snooze-dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { ConversationAction } from "@/components/conversation-list-row";
import { toast } from "@/components/kumo/toast";
import { useSideChatsToDelete } from "@/components/use-side-chats-to-delete";
import { useChatGroups } from "@/lib/chat-groups";
import { type ChatStateFields, isSnoozed } from "@/lib/chat-state";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import { errorMessage } from "@/lib/orpc-error";
import { offerUndo } from "@/lib/undo-toast";

/** One chat, and what can be done with it. */
export type ActionChat = {
	id: string;
	/** Its `ws:` id, or its Home id: how its side chats name it. */
	fullId: string;
	title: string;
	/** Absent: this chat cannot be snoozed, settled or marked. */
	state?: ChatStateFields;
	archived: boolean;
	/** The main Home chat can be neither archived nor deleted. */
	fixed?: boolean;
	running: boolean;
};

export type ChatChange =
	| { type: "state"; change: WorkspaceChatStateChange }
	| { type: "archive"; archived: boolean }
	| { type: "delete" };

const chats = (count: number) => (count === 1 ? "1 chat" : `${count} chats`);

function deletionSummary(targets: ActionChat[], shared: boolean) {
	const names = targets
		.slice(0, 3)
		.map((chat) => `“${chat.title || "Untitled chat"}”`);
	if (targets.length > names.length)
		names.push(`${targets.length - names.length} more`);
	const list = new Intl.ListFormat("en").format(names);
	const scope = shared ? "for everyone in this workspace" : "permanently";
	return `This will delete ${list} and ${targets.length === 1 ? "its" : "their"} messages ${scope}.`;
}

/** The change that puts snooze and settle back as they are in `state`. */
function restoredChatState(state: ChatStateFields): WorkspaceChatStateChange {
	return {
		settled: !!state.settledAt,
		snoozedUntil: isSnoozed(state, Date.now()) ? state.snoozedUntil! : null,
	};
}

/**
 * The menu for one chat or for several selected ones, and the dialogs it
 * opens. Every chat list and chat header uses it.
 */
export function useChatActions({
	run,
	onDone,
	onNewTitle,
	shared = false,
}: {
	/** Changes one chat; a rejection counts it as not changed. */
	run: (id: string, change: ChatChange) => Promise<void> | void;
	/** After a change, with the chats that changed. */
	onDone?: (ids: string[], change: ChatChange) => void;
	/** After a model wrote a chat's title, with the chat's full id. */
	onNewTitle?: (fullId: string) => void;
	/** Others in the workspace lose a deleted chat too. */
	shared?: boolean;
}) {
	type Selection = { targets: ActionChat[]; clear: () => void };
	const [snoozing, setSnoozing] = useState<Selection | null>(null);
	const [grouping, setGrouping] = useState<Selection | null>(null);
	const groups = useChatGroups();
	const [deleting, setDeleting] = useState<Selection | null>(null);
	const removable = deleting?.targets.filter((chat) => !chat.running) ?? [];
	const kept = (deleting?.targets.length ?? 0) - removable.length;
	const only = deleting?.targets.length === 1 ? deleting.targets[0]! : null;
	const sideChats = useSideChatsToDelete(removable.map((chat) => chat.fullId));
	const newTitle = useMutation({
		mutationFn: (fullId: string) =>
			changeConversation(
				{ type: "regenerate_title", conversationId: fullId },
				() => Promise.reject(new Error("This older chat cannot be changed.")),
			),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not write a new title.")),
		onSettled: (_output, _error, fullId) => onNewTitle?.(fullId),
	});

	/** Changes every chat and says how many could not be; gives back the rest. */
	const apply = async (
		targets: ActionChat[],
		change: (chat: ActionChat) => ChatChange,
	) => {
		const results = await Promise.allSettled(
			targets.map(async (chat) => run(chat.id, change(chat))),
		);
		const changed = targets.filter(
			(_, index) => results[index]!.status === "fulfilled",
		);
		if (changed.length)
			onDone?.(
				changed.map((chat) => chat.id),
				change(changed[0]!),
			);
		const failed = targets.length - changed.length;
		if (failed) {
			const reason = errorMessage(
				results.find((result) => result.status === "rejected")?.reason,
				"Try again.",
			);
			toast.error(
				targets.length === 1
					? `The chat could not be changed. ${reason}`
					: `${failed} of ${chats(targets.length)} could not be changed. ${reason}`,
			);
		}
		return changed;
	};
	const said = (count: number, done: string) =>
		`${count === 1 ? "Chat" : chats(count)} ${done}`;
	const setState = async (
		targets: ActionChat[],
		change: WorkspaceChatStateChange,
		done?: string,
	) => {
		const changed = await apply(targets, () => ({ type: "state", change }));
		if (done && changed.length)
			offerUndo(
				said(changed.length, done),
				() =>
					void apply(changed, (chat) => ({
						type: "state",
						change: restoredChatState(chat.state!),
					})),
			);
	};
	const setArchived = async (targets: ActionChat[], archived: boolean) => {
		const changed = await apply(targets, () => ({ type: "archive", archived }));
		if (archived && changed.length)
			offerUndo(
				said(changed.length, "archived"),
				() => void apply(changed, () => ({ type: "archive", archived: false })),
			);
	};
	const remove = useMutation({
		mutationFn: async (targets: ActionChat[]) => {
			const deleted: string[] = [];
			let problem: unknown;
			// One at a time: a chat goes only after its own side chats have.
			for (const chat of targets) {
				try {
					// A selected side chat can go with its selected parent.
					if (!sideChats.ids.has(chat.fullId)) {
						await sideChats.deleteSideChats(chat.fullId);
						await run(chat.id, { type: "delete" });
					}
					deleted.push(chat.id);
				} catch (error) {
					// The others still go.
					problem ??= error;
				}
			}
			if (deleted.length) onDone?.(deleted, { type: "delete" });
			// The dialog of one chat stays open and shows why.
			if (only && problem) throw problem;
			const failed = targets.length - deleted.length;
			if (failed)
				toast.error(
					`${failed} of ${chats(targets.length)} could not be deleted. ${errorMessage(problem, "Try again.")}`,
				);
			else
				toast.message(
					`${only ? "Chat" : chats(deleted.length)} deleted${kept ? `. ${chats(kept)} left out: still replying.` : ""}`,
				);
			deleting?.clear();
			setDeleting(null);
		},
	});

	const actions = (
		selected: ActionChat[],
		{
			clear = () => {},
			extra = [],
		}: {
			clear?: () => void;
			/** What else this one chat's menu offers, before Archive and Delete. */
			extra?: ConversationAction[];
		} = {},
	): ConversationAction[] => {
		const now = (action: () => Promise<void>) => () => {
			clear();
			void action();
		};
		const one = selected.length === 1 ? selected[0]! : null;
		/** "Archive" for one chat, "Archive 3 chats" for several. */
		const label = (verb: string, count: number) =>
			one ? verb : `${verb} ${chats(count)}`;
		const stateful = selected.filter((chat) => chat.state && !chat.archived);
		const settled = stateful.every((chat) => chat.state!.settledAt);
		const unread = stateful.every((chat) => chat.state!.unreadAt);
		const movable = selected.filter((chat) => !chat.fixed);
		const listed = movable.filter((chat) => !chat.archived);
		const grouped = new Set(groups.groups.flatMap((group) => group.chatIds));
		const inGroup = selected.filter((chat) => grouped.has(chat.fullId));
		const idle = movable.filter((chat) => !chat.running);
		return [
			...(one && parseTediChatConversationId(one.fullId)
				? [
						{
							label: "Regenerate title",
							icon: <Sparkle aria-hidden size={14} />,
							disabled: newTitle.isPending,
							onSelect: () => newTitle.mutate(one.fullId),
						},
					]
				: []),
			...(stateful.length
				? [
						one && isSnoozed(one.state!, Date.now())
							? {
									label: "Wake chat",
									icon: <Clock aria-hidden size={14} />,
									onSelect: now(() =>
										setState(stateful, { snoozedUntil: null }),
									),
								}
							: {
									label: `${label("Snooze", stateful.length)}…`,
									icon: <Clock aria-hidden size={14} />,
									opens: true as const,
									onSelect: () => setSnoozing({ targets: stateful, clear }),
								},
						settled
							? {
									label: label("Unsettle", stateful.length),
									icon: <Circle aria-hidden size={14} />,
									onSelect: now(() => setState(stateful, { settled: false })),
								}
							: {
									label: label("Settle", stateful.length),
									icon: <CheckCircle aria-hidden size={14} />,
									onSelect: now(() =>
										setState(stateful, { settled: true }, "settled"),
									),
								},
						{
							label: `${label("Mark", stateful.length)} ${unread ? "read" : "unread"}`,
							icon: unread ? (
								<EnvelopeSimpleOpen aria-hidden size={14} />
							) : (
								<EnvelopeSimple aria-hidden size={14} />
							),
							onSelect: now(() => setState(stateful, { unread: !unread })),
						},
					]
				: []),
			...extra,
			...(selected.length
				? [
						{
							label: `${label("Add", selected.length)} to folder…`,
							icon: <FolderPlus aria-hidden size={14} />,
							opens: true as const,
							onSelect: () => setGrouping({ targets: selected, clear }),
						},
					]
				: []),
			...(inGroup.length
				? [
						{
							label: `${label("Remove", inGroup.length)} from folder`,
							icon: <FolderMinus aria-hidden size={14} />,
							onSelect: () => {
								clear();
								groups.change({
									action: "place",
									chatIds: inGroup.map((chat) => chat.fullId),
									groupId: null,
								});
							},
						},
					]
				: []),
			...(movable.length
				? [
						listed.length
							? {
									label: label("Archive", listed.length),
									icon: <Archive aria-hidden size={14} />,
									onSelect: now(() => setArchived(listed, true)),
								}
							: {
									label: label("Restore", movable.length),
									icon: <ArrowCounterClockwise aria-hidden size={14} />,
									onSelect: now(() => setArchived(movable, false)),
								},
						{
							label: `${label("Delete", idle.length || movable.length)}…`,
							icon: <Trash aria-hidden size={14} />,
							destructive: true,
							disabled: idle.length === 0,
							title:
								idle.length === 0
									? `Stop the ${one ? "reply" : "replies"} first`
									: undefined,
							opens: true as const,
							onSelect: () => {
								remove.reset();
								setDeleting({ targets: movable, clear });
							},
						},
					]
				: []),
		];
	};
	const dialogs = (
		<>
			<ChatSnoozeDialog
				onOpenChange={(open) => {
					if (!open) setSnoozing(null);
				}}
				onSnooze={(snoozedUntil) => {
					if (!snoozing) return;
					snoozing.clear();
					void setState(snoozing.targets, { snoozedUntil }, "snoozed");
				}}
				open={snoozing !== null}
			/>
			<ChatGroupDialog
				chatIds={grouping?.targets.map((chat) => chat.fullId) ?? null}
				control={groups}
				onClose={() => setGrouping(null)}
				onDone={grouping?.clear}
			/>
			<ConfirmDialog
				confirmDisabled={sideChats.checking || sideChats.error !== null}
				confirmLabel="Delete"
				description={
					deleting
						? [
								deletionSummary(removable, shared),
								removable.some(
									(chat) => !parseTediChatConversationId(chat.fullId),
								)
									? "Anything still working in the deleted chats is stopped first. Accepted Work stays on the board."
									: "",
								removable.some((chat) =>
									parseTediChatConversationId(chat.fullId),
								)
									? "Files saved in a workspace stay there."
									: "",
								`You can’t undo this.${sideChats.note}`,
								removable.every((chat) => !chat.archived)
									? `To only hide ${removable.length === 1 ? "it" : "them"}, choose Archive instead.`
									: "",
								kept
									? `${chats(kept)} still replying ${kept === 1 ? "is" : "are"} left out.`
									: "",
							]
								.filter(Boolean)
								.join(" ")
						: null
				}
				destructive
				error={sideChats.error ?? remove.error}
				isPending={remove.isPending}
				onConfirm={() => remove.mutate(removable)}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
				open={deleting !== null}
				pendingLabel="Deleting…"
				title={only ? "Delete chat" : `Delete ${chats(removable.length)}`}
			/>
		</>
	);
	return {
		actions,
		dialogs,
		/** The chat, by full id, whose new title is being written. */
		titling: newTitle.isPending ? newTitle.variables : null,
	};
}

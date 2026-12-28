import {
	Archive,
	ArrowCounterClockwise,
	CheckCircle,
	Circle,
	Clock,
	EnvelopeSimple,
	EnvelopeSimpleOpen,
	Trash,
} from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import { useState } from "react";
import { ChatSnoozeDialog } from "@/components/chat-snooze-dialog";
import { restoredChatState } from "@/components/chat-state-actions";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { ConversationAction } from "@/components/conversation-list-row";
import { toast } from "@/components/kumo/toast";
import { useSideChatsToDelete } from "@/components/use-side-chats-to-delete";
import type { ChatStateFields } from "@/lib/chat-state";
import { errorMessage } from "@/lib/orpc-error";
import { offerUndo } from "@/lib/undo-toast";

/** One selected chat, and what can be done with it. */
export type BulkChat = {
	id: string;
	/** Its `ws:` id, or its Home id: how its side chats name it. */
	fullId: string;
	/** Absent: this chat cannot be snoozed, settled or marked. */
	state?: ChatStateFields;
	archived: boolean;
	/** The main Home chat can be neither archived nor deleted. */
	fixed?: boolean;
	running: boolean;
};

export type BulkChatChange =
	| { type: "state"; change: WorkspaceChatStateChange }
	| { type: "archive"; archived: boolean }
	| { type: "delete" };

const chats = (count: number) => (count === 1 ? "1 chat" : `${count} chats`);

/** The menu for several selected chats, and the dialogs it opens. */
export function useBulkChatActions({
	run,
	onDone,
	deleteNote,
}: {
	/** Changes one chat; a rejection counts it as not changed. */
	run: (id: string, change: BulkChatChange) => Promise<void> | void;
	/** After a batch, with the chats that changed. */
	onDone?: (ids: string[], change: BulkChatChange["type"]) => void;
	/** Said in the delete dialog: who loses the chats and what stays. */
	deleteNote: string;
}) {
	type Selection = { targets: BulkChat[]; clear: () => void };
	const [snoozing, setSnoozing] = useState<Selection | null>(null);
	const [deleting, setDeleting] = useState<Selection | null>(null);
	const removable = deleting?.targets.filter((chat) => !chat.running) ?? [];
	const kept = (deleting?.targets.length ?? 0) - removable.length;
	const sideChats = useSideChatsToDelete(removable.map((chat) => chat.fullId));

	/** Changes every chat and says how many could not be; gives back the rest. */
	const apply = async (
		targets: BulkChat[],
		type: BulkChatChange["type"],
		change: (chat: BulkChat) => BulkChatChange,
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
				type,
			);
		const failed = targets.length - changed.length;
		if (failed)
			toast.error(
				`${failed} of ${chats(targets.length)} could not be changed. ${errorMessage(results.find((result) => result.status === "rejected")?.reason, "Try again.")}`,
			);
		return changed;
	};
	const setState = async (
		targets: BulkChat[],
		change: WorkspaceChatStateChange,
		done?: string,
	) => {
		const changed = await apply(targets, "state", () => ({
			type: "state",
			change,
		}));
		if (done && changed.length)
			offerUndo(
				`${chats(changed.length)} ${done}`,
				() =>
					void apply(changed, "state", (chat) => ({
						type: "state",
						change: restoredChatState(chat.state!),
					})),
			);
	};
	const setArchived = async (targets: BulkChat[], archived: boolean) => {
		const changed = await apply(targets, "archive", () => ({
			type: "archive",
			archived,
		}));
		if (archived && changed.length)
			offerUndo(
				`${chats(changed.length)} archived`,
				() =>
					void apply(changed, "archive", () => ({
						type: "archive",
						archived: false,
					})),
			);
	};
	const remove = useMutation({
		mutationFn: async (targets: BulkChat[]) => {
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
			if (deleted.length) onDone?.(deleted, "delete");
			const failed = targets.length - deleted.length;
			if (failed)
				toast.error(
					`${failed} of ${chats(targets.length)} could not be deleted. ${errorMessage(problem, "Try again.")}`,
				);
			else
				toast.message(
					`${chats(deleted.length)} deleted${kept ? `. ${chats(kept)} left out: still replying.` : ""}`,
				);
		},
		onSettled: () => {
			deleting?.clear();
			setDeleting(null);
		},
	});

	const actions = (
		selected: BulkChat[],
		clear: () => void,
	): ConversationAction[] => {
		const now = (action: () => Promise<void>) => () => {
			clear();
			void action();
		};
		const stateful = selected.filter((chat) => chat.state && !chat.archived);
		const settled = stateful.every((chat) => chat.state!.settledAt);
		const unread = stateful.every((chat) => chat.state!.unreadAt);
		const movable = selected.filter((chat) => !chat.fixed);
		const listed = movable.filter((chat) => !chat.archived);
		const idle = movable.filter((chat) => !chat.running);
		return [
			...(stateful.length
				? [
						{
							label: `Snooze ${chats(stateful.length)}…`,
							icon: <Clock aria-hidden size={14} />,
							onSelect: () => setSnoozing({ targets: stateful, clear }),
						},
						settled
							? {
									label: `Unsettle ${chats(stateful.length)}`,
									icon: <Circle aria-hidden size={14} />,
									onSelect: now(() => setState(stateful, { settled: false })),
								}
							: {
									label: `Settle ${chats(stateful.length)}`,
									icon: <CheckCircle aria-hidden size={14} />,
									onSelect: now(() =>
										setState(stateful, { settled: true }, "settled"),
									),
								},
						{
							label: `Mark ${chats(stateful.length)} ${unread ? "read" : "unread"}`,
							icon: unread ? (
								<EnvelopeSimpleOpen aria-hidden size={14} />
							) : (
								<EnvelopeSimple aria-hidden size={14} />
							),
							onSelect: now(() => setState(stateful, { unread: !unread })),
						},
					]
				: []),
			...(movable.length
				? [
						listed.length
							? {
									label: `Archive ${chats(listed.length)}`,
									icon: <Archive aria-hidden size={14} />,
									onSelect: now(() => setArchived(listed, true)),
								}
							: {
									label: `Restore ${chats(movable.length)}`,
									icon: <ArrowCounterClockwise aria-hidden size={14} />,
									onSelect: now(() => setArchived(movable, false)),
								},
						{
							label: `Delete ${chats(idle.length || movable.length)}…`,
							icon: <Trash aria-hidden size={14} />,
							destructive: true,
							disabled: idle.length === 0,
							title: idle.length === 0 ? "Stop the replies first" : undefined,
							onSelect: () => setDeleting({ targets: movable, clear }),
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
			<ConfirmDialog
				confirmDisabled={sideChats.checking || sideChats.error !== null}
				confirmLabel="Delete"
				description={
					deleting
						? `${deleteNote} You can’t undo this.${sideChats.note}${kept ? ` ${chats(kept)} still replying ${kept === 1 ? "is" : "are"} left out.` : ""}`
						: null
				}
				destructive
				error={sideChats.error}
				isPending={remove.isPending}
				onConfirm={() => remove.mutate(removable)}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
				open={deleting !== null}
				pendingLabel="Deleting…"
				title={`Delete ${chats(removable.length)}`}
			/>
		</>
	);
	return { actions, dialogs };
}

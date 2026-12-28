import {
	CheckCircle,
	Circle,
	Clock,
	EnvelopeSimple,
	EnvelopeSimpleOpen,
} from "@phosphor-icons/react";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import type { ConversationAction } from "@/components/conversation-list-row";
import { type ChatStateFields, chatShelf, isSnoozed } from "@/lib/chat-state";
import { offerUndo } from "@/lib/undo-toast";

/** The change that puts snooze and settle back as they are in `state`. */
export function restoredChatState(
	state: ChatStateFields,
): WorkspaceChatStateChange {
	return {
		settled: !!state.settledAt,
		snoozedUntil: isSnoozed(state, Date.now()) ? state.snoozedUntil! : null,
	};
}

export function snoozeChat(
	state: ChatStateFields,
	snoozedUntil: string,
	change: (next: WorkspaceChatStateChange) => void,
) {
	const before = restoredChatState(state);
	change({ snoozedUntil });
	offerUndo("Chat snoozed", () => change(before));
}

/** Snooze, Settle and Mark unread for one chat's menu. */
export function chatStateActions({
	state,
	now,
	change,
	onSnooze,
}: {
	state: ChatStateFields;
	now: number;
	change: (next: WorkspaceChatStateChange) => void;
	/** Opens the time picker. */
	onSnooze: () => void;
}): ConversationAction[] {
	const shelf = chatShelf(state, now);
	return [
		shelf === "snoozed"
			? {
					label: "Wake chat",
					icon: <Clock aria-hidden size={14} />,
					onSelect: () => change({ snoozedUntil: null }),
				}
			: {
					label: "Snooze…",
					icon: <Clock aria-hidden size={14} />,
					onSelect: onSnooze,
				},
		state.settledAt
			? {
					label: "Unsettle",
					icon: <Circle aria-hidden size={14} />,
					onSelect: () => change({ settled: false }),
				}
			: {
					label: "Settle",
					icon: <CheckCircle aria-hidden size={14} />,
					onSelect: () => {
						const before = restoredChatState(state);
						change({ settled: true });
						offerUndo("Chat settled", () => change(before));
					},
				},
		{
			label: state.unreadAt ? "Mark read" : "Mark unread",
			icon: state.unreadAt ? (
				<EnvelopeSimpleOpen aria-hidden size={14} />
			) : (
				<EnvelopeSimple aria-hidden size={14} />
			),
			onSelect: () => change({ unread: !state.unreadAt }),
		},
	];
}

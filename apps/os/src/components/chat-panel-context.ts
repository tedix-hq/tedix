import {
	createContext,
	type MouseEvent,
	useContext,
	useEffect,
	useEffectEvent,
} from "react";
import type { AgentRunRef } from "@/lib/agent-run-result";

/** What a chat can open in a tab beside itself. */
export type SavedChatPanelTab =
	/** An agent run, by its Work Item. */
	| { kind: "run"; id: string; title: string; executor: string }
	/** The repository changes of a coding run, by its Work Item. */
	| { kind: "changes"; id: string; title: string }
	/** A file the chat made or changed, by its Output. */
	| { kind: "file"; id: string; title: string };

export type ChatPanelTab =
	| SavedChatPanelTab
	| { kind: "subagents"; id: "subagents"; title: "Subagents" }
	| { kind: "terminal"; id: string; title: string }
	| { kind: "device"; id: string; title: string };

/** The runs and files of the open chat, for the panel. */
export type ChatPanelItems = {
	runs: readonly (AgentRunRef & { delegated?: boolean })[];
	files: readonly { id: string; title: string }[];
};

export type ChatPanel = {
	open: (tab: ChatPanelTab) => void;
	publish: (items: ChatPanelItems) => void;
};

/** Null where no panel sits beside the chat: the link opens its page then. */
export const ChatPanelContext = createContext<ChatPanel | null>(null);

export function useChatPanel() {
	return useContext(ChatPanelContext);
}

export function usePublishChatPanelItems(
	read: () => ChatPanelItems,
	enabled: boolean,
) {
	const panel = useChatPanel();
	const items = enabled && panel ? JSON.stringify(read()) : null;
	const publish = useEffectEvent((next: string) =>
		panel?.publish(JSON.parse(next) as ChatPanelItems),
	);
	useEffect(() => {
		if (items !== null) publish(items);
	}, [items]);
}

export function chatPanelTabHref({ kind, id }: SavedChatPanelTab): string {
	const encoded = encodeURIComponent(id);
	if (kind === "file") return `/outputs/${encoded}`;
	return `/work/items/${encoded}${kind === "changes" ? "?tab=runs" : ""}`;
}

/**
 * A plain click opens the tab. Cmd, Ctrl, Shift and middle clicks keep what
 * the browser does with a link: the full page.
 */
export function openInPanel(
	panel: ChatPanel | null,
	tab: ChatPanelTab,
): ((event: MouseEvent) => void) | undefined {
	if (!panel) return undefined;
	return (event) => {
		if (
			event.defaultPrevented ||
			event.button !== 0 ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.altKey
		)
			return;
		event.preventDefault();
		panel.open(tab);
	};
}

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { WorkspaceChatFocusProvider } from "@/lib/workspace-chat-focus";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { useWorkspaceUnread } from "@/lib/workspace-unread";
import { germanCopy } from "@/shared/os-copy-de";
import { ChatOutputLinkContext } from "./chat-markdown-links";
import { ChatRailContext } from "./chat-reading-context";
import type { CaughtUpChat } from "./use-workspace-chat-scroll";
import { WorkspaceChat } from "./workspace-chat";

/** Links in a side chat open their own page: its files are in another workspace. */
const OWN_LINKS = {};

type OnConversations = (conversations: readonly ConversationSummary[]) => void;

export type SideChatSession = {
	id: string;
	parentId: string;
	conversationId?: string;
	title?: string | null;
	workspaceId: string;
	/** A question to send as soon as the side chat opens. */
	ask?: string;
	trigger: HTMLElement | null;
};

export function ChatSideChat({
	session,
	onCreated,
	onConversations,
	sessions,
	show,
	open,
	onOpenChange,
}: {
	session: SideChatSession;
	onCreated: (id: string, conversationId: string) => void;
	onConversations?: OnConversations;
	open: boolean;
	sessions: SideChatSession[];
	show: (id: string) => void;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent
				size="xl"
				finalFocus={() =>
					session.trigger?.isConnected ? session.trigger : undefined
				}
				keepMounted
			>
				<SheetHeader>
					<SheetTitle>
						{session.title || germanCopy("Side chat", "Nebenchat")}
					</SheetTitle>
					{sessions.length > 1 ? (
						<div className="flex gap-1 overflow-x-auto">
							{sessions.map((tab, i) => (
								<Button
									key={tab.id}
									size="sm"
									variant="ghost"
									aria-pressed={tab.id === session.id}
									onClick={() => show(tab.id)}
								>
									{tab.title ||
										`${germanCopy("Side chat", "Nebenchat")} ${i + 1}`}
								</Button>
							))}
						</div>
					) : null}
					<SheetDescription className="max-sm:sr-only">
						{germanCopy(
							"This chat runs in your private Chats workspace. Your parent chat keeps running on its own.",
							"Dieser Chat läuft in deinem privaten Arbeitsbereich Chats. Der Hauptchat läuft unabhängig davon weiter.",
						)}
					</SheetDescription>
				</SheetHeader>
				<SideChatBody
					session={session}
					onCreated={onCreated}
					onConversations={onConversations}
					onOpenChange={onOpenChange}
					chatClassName="h-[min(50dvh,26rem)] min-h-48 max-sm:h-dvh max-sm:min-h-0 max-sm:shrink"
				/>
			</SheetContent>
		</Sheet>
	);
}

/** Shared by the side panel and the sheet. */
export function SideChatBody({
	session,
	onCreated,
	onConversations,
	onOpenChange,
	chatClassName = "min-h-0 flex-1",
}: {
	session: SideChatSession;
	onCreated: (id: string, conversationId: string) => void;
	/** The private workspace's list, for a host without a connection of its own. */
	onConversations?: OnConversations;
	onOpenChange: (open: boolean) => void;
	chatClassName?: string;
}) {
	const [conversationId, setConversationId] = useState(
		session.conversationId ?? null,
	);
	const chat = useRef<HTMLDivElement>(null);
	// A closed sheet or panel and another tab keep the side chat mounted.
	const [shown, setShown] = useState(false);
	useEffect(() => {
		if (!chat.current || typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver((entries) =>
			setShown(!!entries.at(-1)?.isIntersecting),
		);
		observer.observe(chat.current);
		return () => observer.disconnect();
	}, []);
	const [caughtUp, setCaughtUp] = useState<CaughtUpChat | null>(null);
	useWorkspaceUnread(session.workspaceId, {
		enabled: conversationId !== null,
		viewing: {
			conversationId: shown ? conversationId : null,
			chatCaughtUp:
				caughtUp?.workspaceId === session.workspaceId &&
				caughtUp.conversationId === conversationId,
		},
	});
	return (
		<div
			className={`flex flex-col overflow-hidden ${chatClassName}`}
			ref={chat}
		>
			{/* Its browser, links and app selection are not those of the parent chat. */}
			<ChatRailContext.Provider value={null}>
				<ChatOutputLinkContext.Provider value={OWN_LINKS}>
					<WorkspaceChatFocusProvider scope={session.workspaceId}>
						<WorkspaceChat
							workspaceId={session.workspaceId}
							conversationId={conversationId}
							listOpen={false}
							onOpenList={() => onOpenChange(false)}
							onSelectConversation={setConversationId}
							onConversations={onConversations}
							sideChatParentId={session.parentId}
							askOnOpen={session.ask}
							onConversationCreated={(id) => {
								setConversationId(id);
								onCreated(session.id, id);
							}}
							newDraftScope={session.id}
							isolateNewDraftFiles
							hideHeader
							onCaughtUp={setCaughtUp}
							useWorkspaceAgent
							composerLabel={germanCopy(
								"Message side chat",
								"Nachricht im Nebenchat",
							)}
							placeholder={germanCopy(
								"Ask on the side…",
								"Im Nebenchat fragen …",
							)}
							starters={[]}
							emptyText={
								// Home chats are kept elsewhere, so theirs stays unknown here.
								session.parentId.startsWith("ws:")
									? germanCopy(
											"Ask about your chat without interrupting it. This side chat can read its latest messages.",
											"Stelle Fragen zum Hauptchat, ohne ihn zu unterbrechen. Der Nebenchat kann seine neuesten Nachrichten lesen.",
										)
									: germanCopy(
											"Ask something on the side.",
											"Stelle eine Frage im Nebenchat.",
										)
							}
						/>
					</WorkspaceChatFocusProvider>
				</ChatOutputLinkContext.Provider>
			</ChatRailContext.Provider>
		</div>
	);
}

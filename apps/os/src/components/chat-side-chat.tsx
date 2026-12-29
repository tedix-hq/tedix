import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { useMediaQuery } from "@/lib/use-media-query";
import { WorkspaceChatFocusProvider } from "@/lib/workspace-chat-focus";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { useWorkspaceUnread } from "@/lib/workspace-unread";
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
	/** Absent for a side chat started from the side panel, not from a message. */
	appendToParent?: (text: string) => boolean;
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
	onReturn,
}: {
	session: SideChatSession;
	onCreated: (id: string, conversationId: string) => void;
	onConversations?: OnConversations;
	open: boolean;
	sessions: SideChatSession[];
	show: (id: string) => void;
	onOpenChange: (open: boolean) => void;
	onReturn: (text: string) => boolean;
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
					<SheetTitle>{session.title || "Side chat"}</SheetTitle>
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
									{tab.title || `Side chat ${i + 1}`}
								</Button>
							))}
						</div>
					) : null}
					<SheetDescription className="max-sm:sr-only">
						This chat runs in your private Chats workspace. Your parent chat
						keeps running on its own.
					</SheetDescription>
				</SheetHeader>
				<SideChatBody
					session={session}
					onCreated={onCreated}
					onConversations={onConversations}
					onOpenChange={onOpenChange}
					onReturn={onReturn}
					chatClassName="h-[min(50dvh,26rem)] min-h-48 max-sm:h-dvh max-sm:min-h-0 max-sm:shrink"
				/>
			</SheetContent>
		</Sheet>
	);
}

/** The side chat and its conclusion box, for the sheet and for the side panel. */
export function SideChatBody({
	session,
	onCreated,
	onConversations,
	onOpenChange,
	onReturn,
	chatClassName = "min-h-0 flex-1",
}: {
	session: SideChatSession;
	onCreated: (id: string, conversationId: string) => void;
	/** The private workspace's list, for a host without a connection of its own. */
	onConversations?: OnConversations;
	onOpenChange: (open: boolean) => void;
	onReturn: (text: string) => boolean;
	chatClassName?: string;
}) {
	const [conversationId, setConversationId] = useState(
		session.conversationId ?? null,
	);
	const [conclusion, setConclusion] = useState("");
	const phone = useMediaQuery("(max-width: 639px)");
	const [concluding, setConcluding] = useState(false);
	const [returnFailed, setReturnFailed] = useState(false);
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
		<>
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
								composerLabel="Message side chat"
								starters={[]}
								emptyText={
									// Home chats are kept elsewhere, so theirs stays unknown here.
									session.parentId.startsWith("ws:")
										? "Ask about your chat without interrupting it. This side chat can read its latest messages."
										: "Ask something on the side."
								}
								onUseReply={
									session.appendToParent
										? (reply) => {
												setConclusion(reply);
												setReturnFailed(false);
											}
										: undefined
								}
							/>
						</WorkspaceChatFocusProvider>
					</ChatOutputLinkContext.Provider>
				</ChatRailContext.Provider>
			</div>
			{session.appendToParent && phone && !concluding && !conclusion ? (
				// The conversation needs the room, most of all above a keyboard.
				<div className="shrink-0 border-kumo-line border-t px-4 py-1">
					<Button onClick={() => setConcluding(true)} size="sm" variant="ghost">
						Write a conclusion for the parent chat
					</Button>
				</div>
			) : session.appendToParent ? (
				<div className="grid shrink-0 gap-2 border-kumo-line border-t p-4">
					<Label htmlFor="side-chat-conclusion">
						Conclusion for parent chat
					</Label>
					<Textarea
						id="side-chat-conclusion"
						aria-label="Conclusion for parent chat"
						autoFocus={concluding}
						rows={2}
						value={conclusion}
						onChange={(event) => {
							setConclusion(event.target.value);
							setReturnFailed(false);
						}}
					/>
					<Text role="caption" tone={returnFailed ? "error" : "secondary"}>
						{returnFailed
							? "Couldn't add this to the parent draft. Your conclusion is still here."
							: "Review the text here, then add it to the parent draft and press Send there when ready."}
					</Text>
					<Button
						className="justify-self-end"
						disabled={!conclusion.trim()}
						onClick={() => {
							if (!onReturn(conclusion.trim())) {
								setReturnFailed(true);
								return;
							}
							setConclusion("");
							setConcluding(false);
							onOpenChange(false);
						}}
						size="sm"
					>
						Add to parent draft
					</Button>
				</div>
			) : null}
		</>
	);
}

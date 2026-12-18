import { useState } from "react";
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
import { WorkspaceChat } from "./workspace-chat";

export type SideChatSession = {
	id: string;
	parentId: string;
	workspaceId: string;
	appendToParent: (text: string) => boolean;
	trigger: HTMLElement | null;
};

export function ChatSideChat({
	session,
	open,
	onOpenChange,
	onReturn,
}: {
	session: SideChatSession;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onReturn: (text: string) => boolean;
}) {
	const [conversationId, setConversationId] = useState<string | null>(null);
	const [conclusion, setConclusion] = useState("");
	const [returnFailed, setReturnFailed] = useState(false);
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
					<SheetTitle>Side chat</SheetTitle>
					<SheetDescription>
						This conversation runs in your private Chats workspace. Your parent
						chat keeps running on its own.
					</SheetDescription>
				</SheetHeader>
				<div className="flex h-[min(50dvh,26rem)] min-h-48 flex-col overflow-hidden">
					<WorkspaceChat
						workspaceId={session.workspaceId}
						conversationId={conversationId}
						listOpen={false}
						onOpenList={() => onOpenChange(false)}
						onSelectConversation={setConversationId}
						onConversationCreated={setConversationId}
						newDraftScope={session.id}
						isolateNewDraftFiles
						hideHeader
						useWorkspaceAgent
						composerLabel="Message side chat"
						onUseReply={(reply) => {
							setConclusion(reply);
							setReturnFailed(false);
						}}
					/>
				</div>
				<div className="grid shrink-0 gap-2 border-kumo-line border-t p-4">
					<Label htmlFor="side-chat-conclusion">
						Conclusion for parent chat
					</Label>
					<Textarea
						id="side-chat-conclusion"
						aria-label="Conclusion for parent chat"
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
							onOpenChange(false);
						}}
						size="sm"
					>
						Add to parent draft
					</Button>
				</div>
			</SheetContent>
		</Sheet>
	);
}

import { useQuery } from "@tanstack/react-query";
import { Text } from "@/components/kumo/text";
import { WorkspaceChatMessageFiles } from "@/components/workspace-chat-message-files";
import { canvasGadgetsQueryOptions } from "@/lib/query-options/workspaces";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { StartSideChatButton } from "./start-side-chat-button";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { UserBubble } from "./workspace-chat-user-message";

export function TurnPrompt({
	turn,
	showPrompt,
	workspaceId,
	canSaveFiles,
	viewerId,
	tediNames,
	onEdit,
	onStartSideChat,
}: {
	turn: ChatTurn;
	showPrompt: boolean;
	workspaceId: string;
	canSaveFiles: boolean;
	viewerId: string | null;
	tediNames: Record<string, string>;
	onEdit: (() => void) | null;
	onStartSideChat?: (text: string) => void;
}) {
	const own =
		turn.authorKind === "person" &&
		(turn.authorId === "" || turn.authorId === viewerId);
	return (
		<>
			{turn.handedFrom || turn.runReport || turn.commandReport ? (
				<Text role="caption" tone="secondary">
					{turn.text}
				</Text>
			) : showPrompt && (turn.text || turn.attachments?.length) ? (
				<>
					{turn.authorId && !own ? (
						<WorkspaceChatAuthor
							id={turn.authorId}
							kind={turn.authorKind}
							tediNames={tediNames}
						/>
					) : null}
					{turn.text ? (
						<UserBubble
							text={turn.text}
							sentAt={own ? Date.parse(turn.startedAt) : undefined}
							onEdit={own ? onEdit : null}
							actions={
								own && onStartSideChat ? (
									<StartSideChatButton
										onClick={() => onStartSideChat(turn.text)}
									/>
								) : null
							}
						/>
					) : null}
					{!own && turn.text && onStartSideChat ? (
						<div className="self-end">
							<StartSideChatButton onClick={() => onStartSideChat(turn.text)} />
						</div>
					) : null}
					{turn.fromAppId ? (
						<AskedFromApp workspaceId={workspaceId} appId={turn.fromAppId} />
					) : null}
					<WorkspaceChatFocusChip focus={turn.focus} />
				</>
			) : null}
			<WorkspaceChatMessageFiles
				workspaceId={workspaceId}
				files={showPrompt ? turn.attachments : undefined}
				chat={
					turn.attachmentSeq
						? { conversationId: turn.conversationId, seq: turn.attachmentSeq }
						: undefined
				}
				canSave={canSaveFiles}
			/>
		</>
	);
}

/** Under a message an app sent for the person: which app it came from. */
function AskedFromApp({
	workspaceId,
	appId,
}: {
	workspaceId: string;
	appId: string;
}) {
	const apps = useQuery(canvasGadgetsQueryOptions(workspaceId));
	const name = apps.data?.items.find((app) => app.id === appId)?.name;
	return (
		<div
			className="workspace-chat-user"
			data-testid="workspace-chat-asked-from"
		>
			<Text role="caption" tone="secondary">
				Asked from {name ?? "a workspace app"}
			</Text>
		</div>
	);
}
